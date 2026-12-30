package grading

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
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
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := s.q.WithTx(tx)
	batch, err := q.LockBatchByID(ctx, b.ID)
	if err != nil {
		return errNotFound("批次不存在")
	}
	if err := checkOwner(actor, batch.OwnerID); err != nil {
		return err
	}
	sub, err := q.LockSubmissionByID(ctx, id)
	if err != nil || sub.BatchID != batch.ID {
		return errNotFound("答卷不存在")
	}
	if batch.RecheckMode != "smart" || sub.Status != "done" {
		return errConflict("请确认已开启独立复核并等待答卷批改完成")
	}
	rows, err := tx.Query(ctx, `SELECT id FROM question_results WHERE submission_id=$1 AND status='needs_review'
  AND review_hold IS NULL AND NOT teacher_overridden
  AND (recheck_status='failed' OR (recheck_status='skipped' AND recheck_reason IN ('budget_exceeded','provider_unavailable')))
  ORDER BY id COLLATE "C" FOR UPDATE`, id)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, rid := range ids {
		live, err := q.LockQuestionResultByID(ctx, rid)
		if err != nil {
			return err
		}
		requestID := uuid.NewString()
		live.Status = "regrading"
		live.RegradeOptions = mustJSON(map[string]any{"requestId": requestID, "recheckOnly": true})
		live.UpdatedAt = nextUpdatedAt(s.now(), live.UpdatedAt)
		saved, err := upsertQuestionResultTx(ctx, q, live)
		if err != nil {
			return err
		}
		if err = s.enqueueRegradeQuestionTx(ctx, tx, RegradeQuestionArgs{ResultID: rid, BatchID: b.ID, SubmissionID: id, RequestID: requestID}); err != nil {
			return err
		}
		if err = publishResultEventTx(ctx, tx, b.ID, saved); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, rid := range ids {
		retired := s.undo.InvalidateResult(rid)
		s.cleanupRetiredAssets(ctx, retired.Figures, retired.Corrections, retired.Slices, []string{b.OwnerID})
	}
	s.bridge.WriteJSON(w, http.StatusAccepted, map[string]int{"queued": len(ids)})
	return nil
}
