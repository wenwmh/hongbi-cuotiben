package pool

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func (s *Service) handleDeleteQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	if !validateID(qid) {
		return errBad("数据校验失败")
	}

	qv := r.URL.Query()
	expectedUpdatedAt := strings.TrimSpace(qv.Get("expectedUpdatedAt"))
	if expectedUpdatedAt != "" {
		if _, ok := parseISOExpected(expectedUpdatedAt); !ok {
			return errBad("数据校验失败")
		}
	}
	detachUnused := false
	if rawDetach := strings.TrimSpace(qv.Get("detachUnused")); rawDetach != "" {
		switch strings.ToLower(rawDetach) {
		case "true", "1", "yes":
			detachUnused = true
		case "false", "0", "no":
			detachUnused = false
		default:
			return errBad("数据校验失败")
		}
	}

	// Pre-check ownership BEFORE acquiring any row locks (zero lock acquisition on 403).
	pre, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	var retiredKeys []string
	if detachUnused {
		retiredKeys, err = withLockOrderRetry(r.Context(), func() ([]string, error) {
			return s.deleteQuestionDetachTx(r.Context(), actor, qid, expectedUpdatedAt)
		})
	} else {
		retiredKeys, err = s.deleteQuestionDirectTx(r.Context(), actor, qid, expectedUpdatedAt)
	}
	if err != nil {
		return err
	}

	if len(retiredKeys) > 0 {
		s.cleanupRetiredFigureKeys(retiredKeys)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) deleteQuestionDirectTx(ctx context.Context, actor Actor, qid, expectedUpdatedAt string) ([]string, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	live, err := qtx.LockQuestionByID(ctx, qid)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, errNotFound("记录不存在")
		}
		return nil, err
	}
	if err := requireOwnerOrAdmin(actor, live.OwnerID); err != nil {
		return nil, err
	}
	if err := assertExpectedUpdatedAt(expectedUpdatedAt, live.UpdatedAt, "题库题目"); err != nil {
		return nil, err
	}

	hist, err := qtx.HasQuestionDirectHistory(ctx, live.ID)
	if err != nil {
		return nil, err
	}
	if hist.HasItems || hist.HasPqs {
		return nil, errConflict("该题目已被试卷引用，无法删除")
	}
	if hist.HasResults {
		return nil, errConflict("该题目仍关联批改结果，删除会影响历史答卷")
	}
	if hist.HasMistakes {
		return nil, errConflict("该题目仍关联错题记录，删除会影响历史记录")
	}

	if err := qtx.DeleteSpatialRegionsByTargetIDs(ctx, []string{live.ID}); err != nil {
		return nil, err
	}
	if err := qtx.DeleteQuestionByID(ctx, live.ID); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	return collectQuestionFigureKeys(live.FigureImageKey, parseStructuredOptionsJSON(live.StructuredOptions), parsePartsJSON(live.Parts)), nil
}
