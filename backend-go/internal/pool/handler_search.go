package pool

import (
	"context"
	"net/http"
	"strings"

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
	if payload.PaperID != nil && *payload.PaperID != "" {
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

	items, err := s.searchPaperQuestionsCore(r.Context(), ownerID, paperID, rawQ, mode, limit)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, items)
	return nil
}

func (s *Service) searchPaperQuestionsCore(
	ctx context.Context, ownerID, paperID, rawQ, mode string, limit int,
) ([]PaperQuestionView, error) {
	normQ := NormalizeLatexForSearch(rawQ, nil)
	if normQ == "" {
		return []PaperQuestionView{}, nil
	}
	depth := min(500, max(100, limit*3))

	runKeywordOnly := func() ([]PaperQuestionView, error) {
		kw, err := s.queryPaperQuestionKeywordScored(ctx, ownerID, paperID, normQ, limit)
		if err != nil {
			return nil, err
		}
		out := make([]PaperQuestionView, 0, len(kw))
		for _, k := range kw {
			v := k.Item
			mm := scoreKeywordMeta(k.Doc, k.KWScore, rawQ, normQ)
			v.MatchMeta = &mm
			out = append(out, v)
		}
		return out, nil
	}

	if mode == "keyword" {
		return runKeywordOnly()
	}
	target, err := s.resolveEmbeddingTarget(ctx, ownerID)
	if err != nil || target.Mode == "off" {
		return runKeywordOnly()
	}
	if mode == "rerank" || target.UsesExternal {
		if err := s.bridge.TakeAILimit(ownerID); err != nil {
			return nil, err
		}
	}

	vec, space, verr := s.embedWithTarget(ctx, target, normQ)
	if verr != nil || len(vec) != EmbeddingDim {
		return runKeywordOnly()
	}
	kw, err := s.queryPaperQuestionKeywordScored(ctx, ownerID, paperID, normQ, depth)
	if err != nil {
		return nil, err
	}
	near, err := s.queryPaperQuestionNearestScored(ctx, ownerID, paperID, space, vec, depth)
	if err != nil {
		return runKeywordOnly()
	}
	ranked := buildHybridScored(kw, near, space, rawQ, normQ, limit)
	out := make([]PaperQuestionView, 0, len(ranked))
	for _, r := range ranked {
		v := r.Item
		mm := r.MatchMeta
		v.MatchMeta = &mm
		out = append(out, v)
	}
	return out, nil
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
		if payload.PaperID != nil && *payload.PaperID != "" {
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
		items, err := s.searchPaperQuestionsCore(r.Context(), ownerID, paperID, rawQ, mode, limit)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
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
	if payload.PaperID != nil && *payload.PaperID != "" {
		if !validateID(*payload.PaperID) {
			return errBad("数据校验失败")
		}
		filter.PaperID = *payload.PaperID
	}
	if payload.TopicID != nil && *payload.TopicID != "" {
		if !validateID(*payload.TopicID) {
			return errBad("数据校验失败")
		}
		filter.TopicID = *payload.TopicID
	}

	resp, err := s.searchQuestionPage(r.Context(), filter, rawQ, mode, limit, offset)
	if err != nil {
		return err
	}
	if err := s.attachLiveUsageCounts(r.Context(), resp.Items); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}
