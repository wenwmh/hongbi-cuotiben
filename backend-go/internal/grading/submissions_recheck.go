package grading

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

// Enqueue only the incomplete blind reads. Existing request IDs make the
// single-question worker idempotent across River retries and superseded jobs.
func (s *Service) handleRecheckIncomplete(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	ctx := r.Context()
	_, b, err := s.readSub(ctx, actor, id)
	if err != nil {
		return err
	}
	charged := false
	var oldExp, oldExpDet *string
	ids, err := withTransientRetry(ctx, func() ([]string, error) {
		oldExp, oldExpDet = nil, nil
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback(ctx)
		q := s.q.WithTx(tx)
		batch, err := q.LockBatchByID(ctx, b.ID)
		if db.IsNotFound(err) {
			return nil, errNotFound("批次不存在")
		}
		if err != nil {
			return nil, err
		}
		if err := checkOwner(actor, batch.OwnerID); err != nil {
			return nil, err
		}
		sub, err := q.LockSubmissionByID(ctx, id)
		if err != nil && !db.IsNotFound(err) {
			return nil, err
		}
		if db.IsNotFound(err) || sub.BatchID != batch.ID {
			return nil, errNotFound("答卷不存在")
		}
		if err := checkResultWriteAllowedTx(
			ctx, tx, q, batch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再发起复核",
			"该答卷已发还给学生，无法发起复核",
		); err != nil {
			return nil, err
		}
		if batch.RecheckMode != "smart" || sub.Status != "done" {
			return nil, errConflict("请确认已开启独立复核并等待答卷批改完成")
		}
		rows, err := tx.Query(ctx, `SELECT id FROM question_results WHERE submission_id=$1 AND status='needs_review'
  AND review_hold IS NULL AND NOT teacher_overridden
  AND (recheck_status='failed' OR (recheck_status='skipped' AND recheck_reason IN ('budget_exceeded','provider_unavailable')))
  ORDER BY id COLLATE "C" FOR UPDATE`, id)
		if err != nil {
			return nil, err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return nil, err
		}
		if len(ids) == 0 {
			return nil, nil
		}
		results, err := q.ListQuestionResultsByIDs(ctx, ids)
		if err != nil {
			return nil, err
		}
		allowed, err := canRegradeTx(ctx, q, batch.PaperID, results)
		if err != nil {
			return nil, err
		}
		if !allowed {
			return nil, errConflict(inconsistentStandardMsg)
		}
		// The in-memory rate limiter counts each HTTP request once, even on lock retries.
		if !charged {
			if err := s.bridge.TakeAILimit(actor.ID); err != nil {
				return nil, err
			}
			charged = true
		}
		for _, live := range results {
			rid := live.ID
			requestID := uuid.NewString()
			live.Status = "regrading"
			live.RegradeOptions = mustJSON(map[string]any{"requestId": requestID, "recheckOnly": true})
			live.UpdatedAt = nextUpdatedAt(s.now(), live.UpdatedAt)
			saved, err := upsertQuestionResultTx(ctx, q, live)
			if err != nil {
				return nil, err
			}
			if err = s.enqueueRegradeQuestionTx(ctx, tx, RegradeQuestionArgs{ResultID: rid, BatchID: b.ID, SubmissionID: id, RequestID: requestID}); err != nil {
				return nil, err
			}
			if err = publishResultEventTx(ctx, tx, b.ID, saved); err != nil {
				return nil, err
			}
		}
		if _, oldExp, oldExpDet, err = recomputeSubmissionTx(ctx, q, sub, nextUpdatedAt(s.now(), sub.UpdatedAt)); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return ids, nil
	})
	if err != nil {
		return err
	}
	bg := context.Background()
	s.deleteStorageKeys(bg, oldExp, oldExpDet)
	for _, rid := range ids {
		retired := s.undo.InvalidateResult(rid)
		s.cleanupRetiredAssets(bg, retired.Figures, retired.Corrections, retired.Slices, []string{b.OwnerID})
	}
	s.bridge.WriteJSON(w, http.StatusAccepted, map[string]int{"queued": len(ids)})
	return nil
}
