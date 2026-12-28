package pool

import (
	"context"
	"net/http"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type searchPaperQuestionsPayload struct {
	Q       *string `json:"q"`
	Mode    *string `json:"mode"`
	PaperID *string `json:"paperId"`
	Limit   *int    `json:"limit"`
}

type unifiedSearchPayload struct {
	Q          *string `json:"q"`
	Mode       *string `json:"mode"`
	Target     *string `json:"target"`
	PaperID    *string `json:"paperId"`
	PoolStatus *string `json:"poolStatus"`
	Kind       *string `json:"kind"`
	Subject    *string `json:"subject"`
	TopicID    *string `json:"topicId"`
	Limit      *int    `json:"limit"`
	Offset     *int    `json:"offset"`
}

func (s *Service) handleSearchPaperQuestions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var payload searchPaperQuestionsPayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &payload); err != nil {
		return err
	}
	if payload.Q == nil || payload.Mode == nil {
		return errBad("数据校验失败")
	}
	rawQ, ok := validSafeTrimmed(*payload.Q, 1, 4000)
	if !ok {
		return errBad("数据校验失败")
	}
	mode := *payload.Mode
	if mode != "keyword" && mode != "hybrid" && mode != "rerank" {
		return errBad("数据校验失败")
	}
	limit := 20
	if payload.Limit != nil {
		if *payload.Limit < 1 || *payload.Limit > 100 {
			return errBad("数据校验失败")
		}
		limit = *payload.Limit
	}
	ownerID := actor.ID
	paperID := ""
	if payload.PaperID != nil {
		if !validateID(*payload.PaperID) {
			return errBad("数据校验失败")
		}
		p, err := s.q.GetPaperOwnerByID(r.Context(), *payload.PaperID)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if err := requireOwnerOrAdmin(actor, p.OwnerID); err != nil {
			return err
		}
		ownerID = p.OwnerID
		paperID = p.ID
	}

	items, _, err := s.searchPaperQuestionsCore(r.Context(), actor.ID, ownerID, paperID, rawQ, mode, limit, 0)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, items)
	return nil
}

func slicePaperQuestionViews(all []PaperQuestionView, limit, offset int) ([]PaperQuestionView, int) {
	total := len(all)
	start := min(offset, total)
	end := min(start+limit, total)
	out := make([]PaperQuestionView, 0, end-start)
	out = append(out, all[start:end]...)
	return out, total
}

func (s *Service) searchPaperQuestionsCore(
	ctx context.Context, actorID, ownerID, paperID, rawQ, mode string, limit, offset int,
) ([]PaperQuestionView, int, error) {

	normQ := NormalizeLatexForSearch(rawQ, nil)
	if normQ == "" {
		return []PaperQuestionView{}, 0, nil
	}
	needed := offset + limit
	depth := min(500, max(100, needed*3))

	runKeywordOnly := func() ([]PaperQuestionView, int, error) {
		searchCtx, cancel := context.WithTimeout(ctx, searchQueryTimeout)
		defer cancel()
		kw, err := s.queryPaperQuestionKeywordScored(searchCtx, ownerID, paperID, normQ, max(needed, depth))
		if err != nil {
			return nil, 0, err
		}
		all := make([]PaperQuestionView, 0, len(kw))
		for _, k := range kw {
			v := k.Item
			mm := scoreKeywordMeta(k.Doc, k.KWScore, rawQ, normQ)
			v.MatchMeta = &mm
			all = append(all, v)
		}
		out, total := slicePaperQuestionViews(all, limit, offset)
		return out, total, nil
	}

	if mode == "keyword" {
		return runKeywordOnly()
	}
	enhance, stop := context.WithTimeout(ctx, agent.SearchEnhancementBudget)
	defer stop()
	target, err := agent.ReadPolicy(enhance, s.pool, s.box, ownerID, "paper_questions")
	if err != nil || target.Mode == "off" && !(mode == "rerank" && target.Degraded) {
		return runKeywordOnly()
	}

	if mode == "rerank" {
		ranked, err := s.rerankPaperQuestions(ctx, actorID, ownerID, paperID, target, rawQ, normQ, rerankCandidateLimit)
		if err != nil {
			return runKeywordOnly()
		}
		all := make([]PaperQuestionView, 0, len(ranked))
		for _, r := range ranked {
			v := r.Item
			mm := r.MatchMeta
			v.MatchMeta = &mm
			all = append(all, v)
		}
		out, total := slicePaperQuestionViews(all, limit, offset)
		return out, total, nil
	}

	if target.External != nil && s.bridge.TakeAILimit(actorID) != nil {
		return runKeywordOnly()
	}
	vec, space, verr := s.embedWithTarget(enhance, target, normQ)
	if verr != nil || len(vec) != EmbeddingDim {
		return runKeywordOnly()
	}
	// Complete the optional vector lookup before starting the lexical budget.
	near, err := s.queryPaperQuestionNearestScored(enhance, ownerID, paperID, space, vec, depth)
	if err != nil || len(near) == 0 {
		return runKeywordOnly()
	}
	searchCtx, cancel := context.WithTimeout(ctx, searchQueryTimeout)
	defer cancel()
	kw, err := s.queryPaperQuestionKeywordScored(searchCtx, ownerID, paperID, normQ, depth)
	if err != nil {
		return nil, 0, err
	}
	ranked := buildHybridScored(kw, near, space, rawQ, normQ, len(kw)+len(near))
	all := make([]PaperQuestionView, 0, len(ranked))
	for _, r := range ranked {
		v := r.Item
		mm := r.MatchMeta
		v.MatchMeta = &mm
		all = append(all, v)
	}
	out, total := slicePaperQuestionViews(all, limit, offset)
	return out, total, nil
}

func (s *Service) rerankPaperQuestions(
	ctx context.Context, actorID, ownerID, paperID string, target embeddingTarget, rawQ, normQ string, limit int,
) ([]rankedItem[PaperQuestionView], error) {
	if s.rerank != nil || target.External != nil {
		if err := s.bridge.TakeAILimit(actorID); err != nil {
			return nil, err
		}
	}
	lexical, stopLexical := context.WithTimeout(ctx, searchQueryTimeout)
	defer stopLexical()
	kw, err := s.queryPaperQuestionKeywordScored(lexical, ownerID, paperID, normQ, limit)
	if err != nil {
		return nil, err
	}
	var near []scoredEntry[PaperQuestionView]
	enhance, cancel := context.WithTimeout(ctx, agent.SearchEnhancementBudget)
	defer cancel()
	space := target.Space
	if vec, sp, verr := s.embedWithTarget(enhance, target, normQ); verr == nil && len(vec) == EmbeddingDim {
		space = sp
		if nr, nerr := s.queryPaperQuestionNearestScored(enhance, ownerID, paperID, sp, vec, limit); nerr == nil {
			near = nr
		}
	}
	hybrid := buildHybridScored(kw, near, space, rawQ, normQ, limit)
	poolList := make([]PaperQuestionView, 0, limit)
	hybridByID := make(map[string]rankedItem[PaperQuestionView], len(hybrid))
	seen := make(map[string]struct{}, limit)
	for _, r := range hybrid {
		poolList = append(poolList, r.Item)
		hybridByID[r.Doc.ID] = r
		seen[r.Doc.ID] = struct{}{}
	}
	if len(poolList) < 10 {
		if extra, err := s.queryPaperQuestionsRecent(lexical, ownerID, paperID, limit); err == nil {
			for _, ex := range extra {
				if _, ok := seen[ex.ID]; ok {
					continue
				}
				poolList = append(poolList, ex)
				seen[ex.ID] = struct{}{}
				if len(poolList) >= limit {
					break
				}
			}
		}
	}
	if len(poolList) == 0 {
		return nil, nil
	}
	if len(poolList) == 1 {
		if only, ok := hybridByID[poolList[0].ID]; ok {
			return []rankedItem[PaperQuestionView]{only}, nil
		}
		return nil, nil
	}
	if s.rerank == nil {
		return hybrid, nil
	}

	cands := make([]RerankCandidate, len(poolList))
	byID := make(map[string]PaperQuestionView, len(poolList))
	for i, pq := range poolList {
		byID[pq.ID] = pq
		title := "第 " + pq.No + " 题"
		txt := pq.NormalizedText
		if txt == "" {
			txt = pq.StemLatex
		}
		cands[i] = RerankCandidate{ID: pq.ID, Title: title, Text: txt}
	}
	rerankCtx, stopRerank := context.WithTimeout(ctx, agent.SearchRerankBudget)
	defer stopRerank()
	rankedIDs, err := s.rerank(rerankCtx, ownerID, rawQ, cands, limit)
	if err != nil || len(rankedIDs) == 0 {
		return hybrid, nil
	}
	return buildRerankItems(rankedIDs, byID, func(pq PaperQuestionView) searchableDoc {
		return searchableDoc{ID: pq.ID, NormalizedText: pq.NormalizedText, StemLatex: pq.StemLatex}
	}, hybridByID, rawQ, normQ), nil
}

func (s *Service) handleUnifiedSearch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var payload unifiedSearchPayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &payload); err != nil {
		return err
	}
	if payload.Q == nil {
		return errBad("数据校验失败")
	}
	rawQ, ok := validSafeTrimmed(*payload.Q, 1, 4000)
	if !ok {
		return errBad("数据校验失败")
	}
	mode := "hybrid"
	if payload.Mode != nil {
		mode = *payload.Mode
		if mode != "keyword" && mode != "hybrid" && mode != "rerank" {
			return errBad("数据校验失败")
		}
	}
	target := "questions"
	if payload.Target != nil {
		target = *payload.Target
		if target != "questions" && target != "paper_questions" {
			return errBad("数据校验失败")
		}
	}
	limit := 20
	if payload.Limit != nil {
		if *payload.Limit < 1 || *payload.Limit > 100 {
			return errBad("数据校验失败")
		}
		limit = *payload.Limit
	}
	offset := 0
	if payload.Offset != nil {
		if *payload.Offset < 0 {
			return errBad("数据校验失败")
		}
		offset = *payload.Offset
	}

	if target == "paper_questions" {
		ownerID, paperID := actor.ID, ""
		if payload.PaperID != nil {
			if !validateID(*payload.PaperID) {
				return errBad("数据校验失败")
			}
			p, err := s.q.GetPaperOwnerByID(r.Context(), *payload.PaperID)
			if err != nil {
				if db.IsNotFound(err) {
					return errNotFound("记录不存在")
				}
				return err
			}
			if err := requireOwnerOrAdmin(actor, p.OwnerID); err != nil {
				return err
			}
			ownerID, paperID = p.OwnerID, p.ID
		}
		items, total, err := s.searchPaperQuestionsCore(r.Context(), actor.ID, ownerID, paperID, rawQ, mode, limit, offset)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "total": total})
		return nil
	}

	filter := questionListFilter{OwnerID: actor.ID}
	if payload.PoolStatus != nil && *payload.PoolStatus != "" {
		if *payload.PoolStatus == "all" {
			filter.IncludeIncomplete = true
		} else if validPoolStatus(*payload.PoolStatus) {
			filter.PoolStatus = *payload.PoolStatus
		} else {
			return errBad("数据校验失败")
		}
	}
	if payload.Kind != nil && *payload.Kind != "" {
		if !validQuestionKind(*payload.Kind) {
			return errBad("数据校验失败")
		}
		filter.Kind = *payload.Kind
	}
	if payload.Subject != nil && *payload.Subject != "" {
		if !validSafeText(*payload.Subject, 200) {
			return errBad("数据校验失败")
		}
		filter.Subject = strings.TrimSpace(*payload.Subject)
	}
	if payload.PaperID != nil {
		if !validateID(*payload.PaperID) {
			return errBad("数据校验失败")
		}
		filter.PaperID = *payload.PaperID
	}
	if payload.TopicID != nil {
		if !validateID(*payload.TopicID) {
			return errBad("数据校验失败")
		}
		filter.TopicID = *payload.TopicID
	}

	resp, err := s.searchQuestionPage(r.Context(), actor.ID, filter, rawQ, mode, limit, offset)
	if err != nil {
		return err
	}
	if err := s.attachLiveUsageCounts(r.Context(), resp.Items, ""); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}
