package pool

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

type scopeSQL struct {
	from, where, occurrences string
	args                     []any
}

func (q *scopeSQL) add(value any) string {
	q.args = append(q.args, value)
	return fmt.Sprintf("$%d", len(q.args))
}

// Same predicate for all four shortlists and the final read. Only a teacher
// scope joins paper titles. The student path never joins a private question.
func (p searchPlan) scopeSQL() scopeSQL {
	var q scopeSQL
	if p.corpus == "mistakes" {
		q.from = " FROM search_documents d JOIN mistakes src ON src.id=d.source_id AND src.owner_id=d.owner_id"
		q.where = "d.kind='mistakes' AND d.owner_id=" + q.add(p.filter.OwnerID)
		q.occurrences = "'[]'::jsonb"
		if p.ClassID != "" {
			class := q.add(p.ClassID)
			q.where += ` AND EXISTS(SELECT 1 FROM question_results qr JOIN submissions sub ON sub.id=qr.submission_id
 JOIN batches b ON b.id=sub.batch_id JOIN classes c ON c.id=b.class_id
 WHERE qr.id=src.question_result_id AND c.id=` + class + ` AND (c.owner_id=src.owner_id OR
 (sub.student_id=src.owner_id AND EXISTS(SELECT 1 FROM memberships WHERE class_id=c.id AND student_id=src.owner_id))))`
		}
	} else {
		clauses := buildQuestionWhere(p.filter, &q.args)
		q.from = " FROM search_documents d JOIN (SELECT id,owner_id,stem_latex FROM questions WHERE " + strings.Join(clauses, " AND ") + ") src ON src.id=d.source_id AND src.owner_id=d.owner_id"
		q.where = "d.kind='questions' AND d.owner_id=$1"
		occ := ` FROM paper_items pi JOIN papers pp ON pp.id=pi.paper_id AND pp.owner_id=pi.owner_id
 WHERE pi.question_id=d.source_id AND pi.owner_id=d.owner_id AND pp.status='done'`
		if p.PaperID != "" {
			occ += " AND pi.paper_id=" + q.add(p.PaperID)
		}
		if p.ClassID != "" && p.Intent != "variant" {
			occ += ` AND EXISTS(SELECT 1 FROM batches b JOIN classes c ON c.id=b.class_id AND c.owner_id=b.owner_id
 WHERE b.paper_id=pi.paper_id AND b.owner_id=pi.owner_id AND c.id=` + q.add(p.ClassID) + ")"
		}
		if p.Scope == "occurrences" || p.PaperID != "" || p.ClassID != "" && p.Intent != "variant" {
			q.where += " AND EXISTS(SELECT 1" + occ + ")"
		}
		q.occurrences = `coalesce((SELECT jsonb_agg(jsonb_build_object('itemId',pi.id,'paperId',pi.paper_id,'no',pi.no,'title',pp.title)
 ORDER BY pi.paper_id,pi.order_index,pi.id)` + occ + "),'[]'::jsonb)"
	}
	q.where += " AND d.part_key=''"
	if len(p.Exclude) > 0 {
		q.where += " AND NOT(d.source_id=ANY(" + q.add(p.Exclude) + "::text[]))"
	}
	if p.seedHash != "" && p.Intent == "variant" {
		q.where += " AND d.input_hash<>" + q.add(p.seedHash)
	}
	if (p.Intent == "original" || p.Intent == "duplicate") && len(p.doc.Keys) > 0 {
		q.where += " AND (d.math_keys @> " + q.add(p.doc.Keys) + "::text[] OR strpos(search_normalize(src.stem_latex)," + q.add(p.doc.Text) + ")>0)"
	}
	return q
}

type shortlist struct {
	name, reason string
	ids          []string
	err          error
}

// Keep the fused prefix independent of page size and offset. Lexical hits
// outside the prefix are counted and paged separately in source ID order.
const recallDepth = 80

func (p searchPlan) lexical(q *scopeSQL, name string) (score, predicate string) {
	switch name {
	case "fts":
		terms := p.doc.Terms[:min(96, len(p.doc.Terms))]
		if len(terms) == 0 {
			return "", ""
		}
		query := "to_tsquery('simple'," + q.add(strings.Join(terms, " | ")) + ")"
		predicate = "d.fts_vector @@ " + query
		score = "ts_rank_cd(d.fts_vector," + query + ")"
	case "trigram":
		text := q.add(p.doc.Text)
		predicate = "(d.normalized_text % " + text + " OR strpos(d.normalized_text," + text + ")>0)"
		score = "similarity(d.normalized_text," + text + ")+(strpos(d.normalized_text," + text + ")>0)::int"
	case "math":
		if len(p.doc.Keys) == 0 {
			return "", ""
		}
		keys := q.add(p.doc.Keys) + "::text[]"
		predicate = "d.math_keys && " + keys
		score = "(SELECT count(*) FROM unnest(" + keys + ") k WHERE k=ANY(d.math_keys))"
	}
	return score, predicate
}

func (s *Service) recall(ctx context.Context, p searchPlan, name string) shortlist {
	out := shortlist{name: name}
	q := p.scopeSQL()
	score, predicate := p.lexical(&q, name)
	if name == "vector" {
		if p.keyword {
			return out
		}
		var id, space string
		err := s.pool.QueryRow(ctx, `SELECT g.id,g.space FROM search_route_bindings r JOIN search_generations g
 ON g.id=r.active_generation_id WHERE r.owner_id=$1 AND r.corpus=$2`, p.filter.OwnerID, p.corpus).Scan(&id, &space)
		if errors.Is(err, pgx.ErrNoRows) {
			out.reason = "尚无可读代，已按题干和公式搜索"
			return out
		}
		if err != nil {
			out.err = err
			return out
		}
		policy, err := agent.GenerationPolicy(ctx, s.pool, s.box, p.filter.OwnerID, space)
		if err != nil || policy.External != nil && (p.corpus == "mistakes" || s.bridge.TakeAILimit(p.actorID) != nil) {
			out.reason = "当前模型不可用，已按题干和公式搜索"
			return out
		}
		vec, err := agent.GenerationVector(ctx, agent.NewModelGateway(s.netOpts), s.py, policy, p.doc.Text)
		if err != nil {
			out.err = err
			return out
		}
		q.from += ` JOIN search_route_bindings r ON r.owner_id=d.owner_id AND r.corpus=d.kind
 JOIN search_generation_entries e ON e.generation_id=r.active_generation_id AND e.document_id=d.id
 AND e.input_hash=d.input_hash AND e.state='ready'
 JOIN search_generation_embeddings v ON v.generation_id=e.generation_id AND v.document_id=e.document_id AND v.input_hash=d.input_hash`
		score = "1-(v.embedding <=> " + q.add(pgvector.NewVector(vec)) + "::vector)"
		predicate = "r.active_generation_id=" + q.add(id) + " AND " + score + ">0.28"
		if space == agent.LocalEmbeddingSpace {
			out.name = "hash"
		}
	}
	if predicate == "" {
		return out
	}
	sql := "SELECT d.source_id, " + score + " AS relevance" + q.from + " WHERE " + q.where + " AND " + predicate + " ORDER BY relevance DESC,d.source_id LIMIT " + q.add(recallDepth)
	rows, err := s.pool.Query(ctx, sql, q.args...)
	if err != nil {
		out.err = err
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id, nil); err != nil {
			out.err = err
			return out
		}
		out.ids = append(out.ids, id)
	}
	out.err = rows.Err()
	return out
}

type fusion struct {
	score    float64
	channels []string
}

func (s *Service) searchV2(ctx context.Context, p searchPlan) (SearchPage, error) {
	page := SearchPage{QueryID: uuid.NewString(), Scope: p.Scope, Items: []SearchHit{}}
	var wg sync.WaitGroup
	lists := make([]shortlist, 4)
	for i, name := range []string{"fts", "trigram", "math", "vector"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			budget := searchQueryTimeout
			if name == "vector" {
				budget = agent.SearchEnhancementBudget
			}
			channel, cancel := context.WithTimeout(ctx, budget)
			defer cancel()
			lists[i] = s.recall(channel, p, name)
		}()
	}
	wg.Wait()
	scores := map[string]*fusion{}
	var overflow []string
	for _, list := range lists {
		if list.err != nil {
			if list.name != "vector" && list.name != "hash" {
				return page, list.err
			}
			page.Reason = "向量检索暂不可用，已按题干和公式搜索"
			continue
		}
		if list.reason != "" {
			page.Reason = list.reason
		}
		if len(list.ids) == recallDepth && list.name != "vector" && list.name != "hash" {
			overflow = append(overflow, list.name)
		}
		weight := 1.0
		switch list.name {
		case "hash":
			weight = 0.35
		case "math":
			weight = 1.6
		case "vector":
			if p.Intent == "variant" || p.Intent == "practice" {
				weight = 1.4
			}
		}
		for rank, id := range list.ids {
			if scores[id] == nil {
				scores[id] = &fusion{}
			}
			scores[id].score += weight / float64(61+rank)
			scores[id].channels = append(scores[id].channels, list.name)
		}
	}
	page.Degraded = page.Reason != ""
	if len(scores) == 0 {
		return page, nil
	}
	read, cancel := context.WithTimeout(ctx, searchQueryTimeout)
	defer cancel()
	page, err := s.hydrate(read, p, scores, page)
	if err != nil || len(overflow) == 0 {
		return page, err
	}
	return s.lexicalTail(read, p, scores, overflow, page)
}

func (s *Service) hydrate(ctx context.Context, p searchPlan, scores map[string]*fusion, page SearchPage) (SearchPage, error) {
	q := p.scopeSQL()
	ids := make([]string, 0, len(scores))
	for id := range scores {
		ids = append(ids, id)
	}
	sql := `SELECT d.source_id,src.stem_latex,d.input_hash,coalesce(d.facets->'topics','[]'),` + q.occurrences +
		q.from + " WHERE " + q.where + " AND d.source_id=ANY(" + q.add(ids) + "::text[])"
	rows, err := s.pool.Query(ctx, sql, q.args...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var hit SearchHit
		var topics []string
		var digest string
		if err := rows.Scan(&hit.ID, &hit.StemLatex, &digest, &topics, &hit.Occurrences); err != nil {
			return page, err
		}
		result := scores[hit.ID]
		hit.Channels = result.channels
		exact := strings.Contains(buildMathDocument(hit.StemLatex).Text, p.doc.Text)
		if exact || p.seedHash == digest {
			result.score += 0.1
		}
		p.explain(&hit, topics, exact)
		page.Items = append(page.Items, hit)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	sort.Slice(page.Items, func(i, j int) bool {
		a, b := page.Items[i].ID, page.Items[j].ID
		if scores[a].score == scores[b].score {
			return a < b
		}
		return scores[a].score > scores[b].score
	})
	page.Total = len(page.Items)
	start := min(page.Total, p.Offset)
	end := min(page.Total, start+p.Limit)
	page.HasMore = end < page.Total
	page.Items = page.Items[start:end]
	return page, nil
}

func (p searchPlan) explain(hit *SearchHit, topics []string, exact bool) {
	if slices.Contains(hit.Channels, "math") {
		hit.Evidence = append(hit.Evidence, "公式或目标匹配")
	}
	if slices.ContainsFunc(topics, func(topic string) bool { return topic != "" && strings.Contains(p.doc.Text, topic) }) {
		hit.Evidence = append(hit.Evidence, "考点匹配")
	}
	if exact || slices.Contains(hit.Channels, "fts") {
		hit.Evidence = append(hit.Evidence, "题面匹配")
	}
	if slices.Contains(hit.Channels, "trigram") {
		hit.Evidence = append(hit.Evidence, "字面相似")
	}
	if slices.Contains(hit.Channels, "hash") {
		hit.Evidence = append(hit.Evidence, "字面增强")
	}
	if slices.Contains(hit.Channels, "vector") {
		hit.Evidence = append(hit.Evidence, "语义相关")
	}
}

// Exclude the entire fused prefix, including hits that also match a channel
// beyond its shortlist. Only the requested page needs stems and paper titles.
func (s *Service) lexicalTail(ctx context.Context, p searchPlan, scores map[string]*fusion, overflow []string, page SearchPage) (SearchPage, error) {
	q := p.scopeSQL()
	exclude := make([]string, 0, len(scores))
	for id := range scores {
		exclude = append(exclude, id)
	}
	var predicates, channels []string
	for _, name := range overflow {
		_, match := p.lexical(&q, name)
		predicates = append(predicates, match)
		channels = append(channels, "CASE WHEN "+match+" THEN '"+name+"' END")
	}
	from := q.from + " WHERE " + q.where + " AND d.source_id <> ALL(" + q.add(exclude) + "::text[]) AND (" + strings.Join(predicates, " OR ") + ")"
	var total int
	if err := s.pool.QueryRow(ctx, "SELECT count(*)"+from, q.args...).Scan(&total); err != nil {
		return page, err
	}
	offset := max(0, p.Offset-page.Total)
	limit := p.Limit - len(page.Items)
	page.Total += total
	page.HasMore = page.Total-p.Offset > p.Limit
	if limit == 0 || offset >= total {
		return page, nil
	}
	sql := "SELECT d.source_id,src.stem_latex,coalesce(d.facets->'topics','[]')," + q.occurrences +
		",array_remove(ARRAY[" + strings.Join(channels, ",") + "],NULL)" + from +
		" ORDER BY d.source_id LIMIT " + q.add(limit) + " OFFSET " + q.add(offset)
	rows, err := s.pool.Query(ctx, sql, q.args...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var hit SearchHit
		var topics []string
		if err := rows.Scan(&hit.ID, &hit.StemLatex, &topics, &hit.Occurrences, &hit.Channels); err != nil {
			return page, err
		}
		p.explain(&hit, topics, false)
		page.Items = append(page.Items, hit)
	}
	return page, rows.Err()
}
