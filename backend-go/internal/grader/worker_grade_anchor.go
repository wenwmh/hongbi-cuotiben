package grader

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// ensureDraftStandardForGrade coordinates Solve-Before-Grade via isolated QueueAnchor + PG LISTEN/NOTIFY.
func (w *GradeSubmissionWorker) ensureDraftStandardForGrade(
	ctx context.Context,
	sub sqlcgen.UpdateSubmissionStateRow,
	initBatch sqlcgen.GetBatchByIDRow,
	pages []agent.PageImage,
	procToken string,
) (sqlcgen.GetBatchByIDRow, error) {
	deps := w.Deps
	leaseDur := deps.SolveLeaseDuration
	if leaseDur <= 0 {
		leaseDur = SolveLeaseDuration
	}
	for attempt := 0; attempt < 4; attempt++ {
		action, token, liveBatch, err := w.acquireOrWaitSolveLease(ctx, initBatch.ID, sub.ID, leaseDur)
		if err != nil {
			return initBatch, err
		}
		if action == "done" {
			return liveBatch, nil
		}
		if action == "enqueued" {
			_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
				Type: "batch_draft", BatchID: initBatch.ID, Status: "generating", ProgressText: "正在独立求解生成批次共享标准",
			})
			_, _ = w.updateSubmissionState(ctx, sub.ID, procToken, "grading", "正在等待独立定锚完成", nil, sub.PageCount, sub.RenderedPageSetID)
		} else if action == "inline" {
			_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
				Type: "batch_draft", BatchID: initBatch.ID, Status: "generating", ProgressText: "正在独立求解生成批次共享标准",
			})
			subRow, gerr := sqlcgen.New(deps.Pool).GetSubmissionByID(ctx, sub.ID)
			if gerr != nil {
				return initBatch, gerr
			}
			_, err = ExecuteSolveAnchor(ctx, deps, liveBatch, subRow, token, pages, func(text string) {
				_, _ = w.updateSubmissionState(ctx, sub.ID, procToken, "grading", text, nil, sub.PageCount, sub.RenderedPageSetID)
			})
			if err != nil {
				return initBatch, err
			}
			latest, err := sqlcgen.New(deps.Pool).GetBatchByID(ctx, initBatch.ID)
			if err != nil {
				return initBatch, err
			}
			ds := ParseDraftStandard(latest.DraftStandard)
			if !needsSolveBeforeGradeLive(ctx, sqlcgen.New(deps.Pool), latest) || (ds != nil && ds.Status == "ready" && len(ds.Questions) > 0) {
				return latest, nil
			}
			if ds != nil && ds.Status == "failed" {
				return initBatch, fmt.Errorf("批次共享标准定锚失败：%s", firstNonEmpty(derefStr(ds.Error), "请检查模型配置后重试"))
			}
			continue
		} else {
			_, _ = w.updateSubmissionState(ctx, sub.ID, procToken, "grading", "正在等待同批首卷完成独立定锚", nil, sub.PageCount, sub.RenderedPageSetID)
		}
		latest, err := w.waitForDraftStandard(ctx, initBatch.ID, leaseDur)
		if err != nil {
			return initBatch, err
		}
		ds := ParseDraftStandard(latest.DraftStandard)
		if !needsSolveBeforeGradeLive(ctx, sqlcgen.New(deps.Pool), latest) || (ds != nil && ds.Status == "ready" && len(ds.Questions) > 0) {
			return latest, nil
		}
	}
	return initBatch, errors.New("批次共享标准定锚尚未就绪，请稍后重试")
}

func (w *GradeSubmissionWorker) acquireOrWaitSolveLease(ctx context.Context, batchID, subID string, leaseDur time.Duration) (string, string, sqlcgen.GetBatchByIDRow, error) {
	tx, err := w.Deps.Pool.Begin(ctx)
	if err != nil {
		return "", "", sqlcgen.GetBatchByIDRow{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockBatchByID(ctx, batchID)
	if err != nil {
		return "", "", sqlcgen.GetBatchByIDRow{}, err
	}
	asGet := sqlcgen.GetBatchByIDRow(live)
	if !needsSolveBeforeGradeLive(ctx, q, asGet) {
		return "done", "", asGet, nil
	}
	ds := ParseDraftStandard(live.DraftStandard)
	if ds != nil && ds.Status == "ready" && len(ds.Questions) > 0 {
		return "done", "", asGet, nil
	}
	if IsSolveLeaseActive(ds, time.Now().UTC(), leaseDur) {
		return "wait", derefStr(ds.SolvingToken), asGet, nil
	}
	token := uuid.NewString()
	prevTS := ""
	if ds != nil {
		prevTS = ds.UpdatedAt
	}
	ts := NextUpdatedAtISO(prevTS)
	owner := "job"
	if w.Deps.RiverClient == nil {
		owner = "inline"
	}
	nextDS := DraftStandard{
		Status: "solving", SourceSubmissionID: &subID, SolvingToken: &token, SolvingOwner: &owner,
		SolvingStartedAt: &ts, UpdatedAt: ts, Questions: []DraftStandardQuestion{},
	}
	if ds != nil {
		nextDS.GeneratedAt = ds.GeneratedAt
		if len(ds.Questions) > 0 {
			nextDS.Questions = ds.Questions
		}
	}
	if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{
		ID: batchID, DraftStandard: mustMarshalNoEscape(nextDS),
	}); err != nil {
		return "", "", sqlcgen.GetBatchByIDRow{}, err
	}
	if w.Deps.RiverClient != nil {
		if _, err := w.Deps.RiverClient.InsertTx(ctx, tx, queue.SolveAnchorArgs{
			BatchID: batchID, SubmissionID: subID, Token: token,
		}, nil); err != nil {
			return "", "", sqlcgen.GetBatchByIDRow{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return "", "", sqlcgen.GetBatchByIDRow{}, err
		}
		return "enqueued", token, asGet, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return "", "", sqlcgen.GetBatchByIDRow{}, err
	}
	return "inline", token, asGet, nil
}

func (w *GradeSubmissionWorker) waitForDraftStandard(ctx context.Context, batchID string, leaseDur time.Duration) (sqlcgen.GetBatchByIDRow, error) {
	waitTimeout := w.Deps.SolveWaitTimeout
	if waitTimeout <= 0 {
		waitTimeout = SolveWaitTimeout
	}
	if waitTimeout < leaseDur {
		waitTimeout = leaseDur
	}
	initDeadline := time.Now().Add(waitTimeout)
	var subCh <-chan queue.Notification
	var unsub func()
	if w.Deps.NotifyBus != nil {
		subCh, unsub = w.Deps.NotifyBus.Subscribe(queue.NotifyChannelBatchEvents, 32)
		defer unsub()
	}
	q := sqlcgen.New(w.Deps.Pool)
	delay := 150 * time.Millisecond
	for {
		live, err := q.GetBatchByID(ctx, batchID)
		if err != nil {
			return sqlcgen.GetBatchByIDRow{}, err
		}
		if !needsSolveBeforeGradeLive(ctx, q, live) {
			return live, nil
		}
		ds := ParseDraftStandard(live.DraftStandard)
		if ds != nil && ds.Status == "ready" && len(ds.Questions) > 0 {
			return live, nil
		}
		if ds != nil && ds.Status == "failed" {
			return live, fmt.Errorf("批次共享标准定锚失败：%s", firstNonEmpty(derefStr(ds.Error), "请检查模型配置后重试"))
		}
		if !IsSolveLeaseActive(ds, time.Now().UTC(), leaseDur) {
			return live, nil
		}
		effDeadline := initDeadline
		if ds != nil && ds.SolvingStartedAt != nil {
			if renewal, perr := time.Parse(time.RFC3339Nano, *ds.SolvingStartedAt); perr == nil {
				if slid := renewal.Add(waitTimeout); slid.After(effDeadline) {
					effDeadline = slid
				}
			}
		}
		rem := time.Until(effDeadline)
		if rem <= 0 {
			return live, errors.New("等待批次共享标准定锚超时，请稍后重试")
		}
		timer := time.NewTimer(min(delay, rem))
		select {
		case <-ctx.Done():
			timer.Stop()
			return live, ctx.Err()
		case n, ok := <-subCh:
			timer.Stop()
			if ok && n.Payload != "" {
				var ev BatchEventPayload
				if json.Unmarshal([]byte(n.Payload), &ev) == nil && ev.BatchID == batchID && ev.Type == "batch_draft" {
					delay = 150 * time.Millisecond
					continue
				}
			}
		case <-timer.C:
		}
		delay = min(time.Second, time.Duration(float64(delay)*1.5))
	}
}
