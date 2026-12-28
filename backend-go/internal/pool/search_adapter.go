package pool

import (
	"context"
	"strings"
)

// Existing clients keep their DTOs and legacy index until a generation is
// activated. A caller may opt into the lexical projection before activation.
func (s *Service) useProjection(ctx context.Context, owner, mode string) bool {
	if mode == "rerank" {
		return false
	}
	if mode == "structured" {
		return true
	}
	var active bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM search_route_bindings WHERE owner_id=$1 AND corpus='questions' AND active_generation_id IS NOT NULL)`, owner).Scan(&active)
	return err == nil && active
}

func legacyMeta(hit SearchHit, reason string) *MatchMeta {
	channels := []string{}
	for _, name := range hit.Channels {
		switch name {
		case "hash":
			channels = append(channels, "lexical_hash")
		case "vector":
			channels = append(channels, "semantic")
		default:
			channels = append(channels, "keyword")
		}
	}
	evidence := strings.Join(hit.Evidence, " · ")
	if reason != "" {
		evidence += " · " + reason
	}
	score := min(95, 45+len(hit.Channels)*12)
	tier, label := matchTierFromScore(score)
	return &MatchMeta{Score: score, Tier: tier, Label: label, Channels: sortedUnique(channels), MatchedTerms: []string{}, Reason: evidence}
}

func (s *Service) projectedPool(ctx context.Context, actor string, f questionListFilter, raw, mode string, limit, offset int) (ListPoolQuestionsResponse, error) {
	out, err := s.projectedQuestions(ctx, actor, f, raw, mode, limit, offset)
	if err != nil || !f.IncludeIncomplete {
		return out, err
	}
	// Incomplete items have no projection. Keep them searchable only for explicit
	// poolStatus=all, after the ranked results and with the same filters.
	f.PoolStatus = "incomplete"
	tail, err := s.searchQuestionPage(ctx, actor, f, raw, "keyword", limit-len(out.Items), max(0, offset-out.Total))
	out.Total += tail.Total
	out.Items = append(out.Items, tail.Items...)
	return out, err
}

func (s *Service) projectedQuestions(ctx context.Context, actor string, f questionListFilter, raw, mode string, limit, offset int) (ListPoolQuestionsResponse, error) {
	p := searchPlan{SearchRequest: SearchRequest{Scope: "pool", Intent: "find", Limit: limit, Offset: offset, PaperID: f.PaperID},
		filter: f, actorID: actor, corpus: "questions", doc: buildMathDocument(raw), keyword: mode == "keyword"}
	page, err := s.searchV2(ctx, p)
	out := ListPoolQuestionsResponse{Items: []PoolQuestionView{}, Total: page.Total, Degraded: page.Degraded}
	if err != nil || len(page.Items) == 0 {
		return out, err
	}
	ids := make([]string, len(page.Items))
	for i, h := range page.Items {
		ids[i] = h.ID
	}
	rows, err := s.pool.Query(ctx, "SELECT "+selectColsForQuestions(f.Summary)+` FROM questions WHERE owner_id=$1 AND id=ANY($2::text[]) AND pool_status<>'incomplete' ORDER BY array_position($2,id)`, f.OwnerID, ids)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	hits := map[string]SearchHit{}
	for _, hit := range page.Items {
		hits[hit.ID] = hit
	}
	for rows.Next() {
		row, err := scanPoolQuestionRow(rows)
		if err != nil {
			return out, err
		}
		v := buildPoolQuestionView(row, 0, false)
		v.MatchMeta = legacyMeta(hits[v.ID], "")
		v.Occurrences = hits[v.ID].Occurrences
		out.Items = append(out.Items, v)
	}
	return out, rows.Err()
}

func (s *Service) projectedPapers(ctx context.Context, actor, owner, paper, raw, mode string, limit, offset int) ([]PaperQuestionView, int, error) {
	p := searchPlan{SearchRequest: SearchRequest{Scope: "occurrences", Intent: "find", Limit: limit, Offset: offset, PaperID: paper},
		filter: questionListFilter{OwnerID: owner, PaperID: paper}, actorID: actor, corpus: "questions", doc: buildMathDocument(raw), keyword: mode == "keyword"}
	page, err := s.searchV2(ctx, p)
	if err != nil {
		return nil, 0, err
	}
	ids := []string{}
	hits := map[string]SearchHit{}
	for _, h := range page.Items {
		if len(h.Occurrences) == 0 {
			continue
		}
		id := h.Occurrences[0].ItemID
		ids = append(ids, id)
		hits[id] = h
	}
	rows, err := s.pool.Query(ctx, "SELECT "+paperQuestionSelectLite+` FROM paper_items pi JOIN questions q ON q.id=pi.question_id AND q.owner_id=pi.owner_id
 WHERE pi.owner_id=$1 AND pi.id=ANY($2::text[]) AND q.pool_status<>'incomplete' ORDER BY array_position($2,pi.id)`, owner, ids)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items := []PaperQuestionView{}
	for rows.Next() {
		v, err := scanPaperQuestionRow(rows)
		if err != nil {
			return nil, 0, err
		}
		h := hits[v.ID]
		if v.QuestionID == nil || *v.QuestionID != h.ID {
			continue
		}
		v.Occurrences = h.Occurrences
		v.MatchMeta = legacyMeta(h, page.Reason)
		items = append(items, v)
	}
	return items, page.Total, rows.Err()
}
