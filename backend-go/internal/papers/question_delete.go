package papers

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func (s *Service) handleDeletePaperQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	return s.execDeletePaperQuestion(w, r, actor, pq.PaperID, pq.ID)
}

func (s *Service) handleDeletePaperQuestionByPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	pid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	if _, err := s.readPaper(r.Context(), actor, pid); err != nil {
		return err
	}
	return s.execDeletePaperQuestion(w, r, actor, pid, qid)
}

func (s *Service) execDeletePaperQuestion(w http.ResponseWriter, r *http.Request, actor Actor, pid, qid string) error {
	expTime, hasExp, err := parseExpectedUpdatedAt(r.URL.Query().Get("expectedUpdatedAt"))
	if err != nil {
		return err
	}
	retiredKeys, err := withLockOrderRetry(r.Context(), func() ([]string, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		livePaper, lockedBatchIDs, err := lockPaperForDeletionTx(r.Context(), qtx, pid)
		if err != nil {
			return nil, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return nil, err
		}
		if livePaper.Status != "done" {
			return nil, errConflict("试卷尚未完成")
		}
		lockedQs, err := qtx.LockPaperReferencedQuestions(r.Context(), sqlcgen.LockPaperReferencedQuestionsParams{
			PaperID: pid, Column2: qid,
		})
		if err != nil {
			return nil, err
		}
		prelockedQ := make(map[string]sqlcgen.LockPaperReferencedQuestionsRow, len(lockedQs))
		for _, q := range lockedQs {
			prelockedQ[q.ID] = q
		}
		items, mirrors, err := guardPaperDeletionTx(r.Context(), qtx, pid, lockedBatchIDs, qid)
		if err != nil {
			return nil, err
		}
		if len(mirrors) == 0 {
			return nil, errNotFound("题目不存在")
		}
		m := mirrors[0]
		if hasExp && !updatedAtMatches(expTime, m.UpdatedAt) {
			return nil, errPrecondition("试卷题目已发生变化，请刷新后重新确认删除", map[string]any{"paper": toPaperView(livePaper)})
		}

		stamp := nextUpdatedAt(s.now(), livePaper.UpdatedAt, m.UpdatedAt)
		ret := collectFigureKeys(m.FigureImageKey, parseStructuredOptions(m.StructuredOptions), parseQuestionParts(m.Parts))
		var refQIDs []string
		for _, it := range items {
			refQIDs = append(refQIDs, it.QuestionID)
			if err := qtx.DeletePaperItemByID(r.Context(), it.ID); err != nil {
				return nil, err
			}
		}
		if m.QuestionID != nil {
			refQIDs = append(refQIDs, *m.QuestionID)
		}
		if err := qtx.DeletePaperQuestionByID(r.Context(), qid); err != nil {
			return nil, err
		}
		if err := deleteSpatialRegionsForTargetsTx(r.Context(), qtx, []string{qid, derefStr(m.QuestionID)}, pid); err != nil {
			return nil, err
		}
		if err := refreshQuestionUsageWithMapTx(r.Context(), qtx, refQIDs, stamp, prelockedQ); err != nil {
			return nil, err
		}

		remaining, err := qtx.ListPaperQuestionsByPaperID(r.Context(), pid)
		if err != nil {
			return nil, err
		}
		changed := make([]bool, len(remaining))
		for i, row := range remaining {
			if row.OrderIndex != int32(i) {
				changed[i] = true
				remaining[i].OrderIndex = int32(i)
			}
		}
		// Update paper_items (table 6) BEFORE paper_questions (table 7)
		if err := syncPaperItemOrderTx(r.Context(), qtx, pid, remaining, stamp); err != nil {
			return nil, err
		}
		for i, row := range remaining {
			if changed[i] {
				if err := qtx.UpdatePaperQuestionOrder(r.Context(), sqlcgen.UpdatePaperQuestionOrderParams{
					ID: row.ID, OrderIndex: row.OrderIndex, UpdatedAt: stamp,
				}); err != nil {
					return nil, err
				}
			}
		}
		if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
			ID: pid, FullLatex: renderPaperFullLatex(livePaper.Title, remaining), UpdatedAt: stamp,
		}); err != nil {
			return nil, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return nil, err
		}
		return ret, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(r.Context(), retiredKeys)
	w.WriteHeader(http.StatusNoContent)
	return nil
}
