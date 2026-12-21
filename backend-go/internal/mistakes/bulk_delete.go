package mistakes

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
)

func (s *Service) handleDeleteMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	live, err := qtx.LockMistakeByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, live.OwnerID); err != nil {
		return err
	}
	if err := qtx.DeleteMistakeByID(r.Context(), live.ID); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	s.cleanupRetiredMistakeFiles(r.Context(), []string{derefStr(live.FigureImageKey)}, collectCorrectionImageKeys(live.Corrections))
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) handleBulkMistakes(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req bulkMistakesRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 1<<20, &req); err != nil {
		return err
	}
	if len(req.IDs) == 0 || len(req.IDs) > 200 {
		return errBadRequest("数据校验失败")
	}
	for _, mid := range req.IDs {
		if !validIDRe.MatchString(mid) {
			return errBadRequest("数据校验失败")
		}
	}
	switch req.Action {
	case "master", "unmaster", "favorite", "unfavorite", "add_topic", "remove_topic", "delete":
	default:
		return errBadRequest("数据校验失败")
	}
	if (req.Action == "add_topic" || req.Action == "remove_topic") && (req.TopicID == nil || !validIDRe.MatchString(*req.TopicID)) {
		return errBadRequest("请选择目标专题")
	}
	if req.TopicID != nil && !validIDRe.MatchString(*req.TopicID) {
		return errBadRequest("数据校验失败")
	}
	orderedIDs := uniqueSorted(req.IDs)

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	var topicOwnerID string
	if req.TopicID != nil {
		t, err := qtx.LockTopicByID(r.Context(), *req.TopicID)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if err := checkOwner(actor, t.OwnerID); err != nil {
			return err
		}
		topicOwnerID = t.OwnerID
	}

	lockedRows, err := qtx.LockMistakesByIDs(r.Context(), orderedIDs)
	if err != nil {
		return err
	}
	at := s.now()
	updated := 0
	var retiredFigs, retiredCorrs []string
	for _, live := range lockedRows {
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return err
		}
		if topicOwnerID != "" && topicOwnerID != live.OwnerID {
			return errForbidden("没有权限")
		}
		if req.Action == "delete" {
			if live.FigureImageKey != nil && *live.FigureImageKey != "" {
				retiredFigs = append(retiredFigs, *live.FigureImageKey)
			}
			retiredCorrs = append(retiredCorrs, collectCorrectionImageKeys(live.Corrections)...)
			if err := qtx.DeleteMistakeByID(r.Context(), live.ID); err != nil {
				return err
			}
			updated++
			continue
		}
		fav, mast := live.Favorite, live.Mastered
		tids := parseStringsJSON(live.TopicIds)
		switch req.Action {
		case "master":
			mast = true
		case "unmaster":
			mast = false
		case "favorite":
			fav = true
		case "unfavorite":
			fav = false
		case "add_topic":
			found := false
			for _, id := range tids {
				if id == *req.TopicID {
					found = true
					break
				}
			}
			if !found {
				tids = append(tids, *req.TopicID)
			}
		case "remove_topic":
			next := make([]string, 0, len(tids))
			for _, id := range tids {
				if id != *req.TopicID {
					next = append(next, id)
				}
			}
			tids = next
		}
		if _, err := qtx.UpsertMistake(r.Context(), sqlcgen.UpsertMistakeParams{
			ID: live.ID, OwnerID: live.OwnerID, QuestionResultID: live.QuestionResultID,
			PaperQuestionID: live.PaperQuestionID, QuestionID: live.QuestionID, Title: live.Title,
			StemLatex: live.StemLatex, StudentWrongLatex: live.StudentWrongLatex, AnalysisLatex: live.AnalysisLatex,
			FigureSvg: live.FigureSvg, FigureImageKey: live.FigureImageKey, FigureMode: live.FigureMode,
			TopicIds: mustJSON(tids), Favorite: fav, Mastered: mast, Corrections: live.Corrections,
			SimilarItems: live.SimilarItems, AttemptCount: live.AttemptCount, HistoryResultIds: live.HistoryResultIds,
			NormalizedText: live.NormalizedText, Column21: "", EmbeddingSpace: live.EmbeddingSpace,
			CreatedAt: live.CreatedAt, UpdatedAt: at, Column25: true,
		}); err != nil {
			return err
		}
		updated++
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	s.cleanupRetiredMistakeFiles(r.Context(), retiredFigs, retiredCorrs)
	s.bridge.WriteJSON(w, http.StatusOK, map[string]int{"updated": updated})
	return nil
}

func collectCorrectionImageKeys(raw []byte) []string {
	var keys []string
	for _, c := range parseCorrectionsJSON(raw) {
		if c.ImageKey != nil && *c.ImageKey != "" {
			keys = append(keys, *c.ImageKey)
		}
	}
	return keys
}

func (s *Service) cleanupRetiredMistakeFiles(ctx context.Context, figKeys, corrKeys []string) {
	if s.store == nil {
		return
	}
	for _, k := range uniqueSorted(figKeys) {
		ref, err := s.q.IsMistakeFigureKeyReferenced(ctx, &k)
		if err == nil && !ref {
			_ = s.store.Delete(ctx, k)
		}
	}
	for _, k := range uniqueSorted(corrKeys) {
		_ = s.store.Delete(ctx, k)
	}
}
