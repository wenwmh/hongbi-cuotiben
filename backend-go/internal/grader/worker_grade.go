package grader

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

const (
	riverAnchorQuickWait      = 3 * time.Second
	riverAnchorSnoozeInterval = 6 * time.Second
)

var errSnoozeForAnchor = errors.New("snooze grade_submission waiting for batch solve_anchor")

// GradeSubmissionWorker executes "grade_submission" River jobs on QueueDefault.
type GradeSubmissionWorker struct {
	river.WorkerDefaults[queue.GradeSubmissionArgs]
	Deps *WorkerDeps
}

func (w *GradeSubmissionWorker) Work(ctx context.Context, job *river.Job[queue.GradeSubmissionArgs]) error {
	if w.Deps == nil || w.Deps.Pool == nil {
		return errors.New("grade_submission worker dependencies not configured")
	}
	if err := w.RunSubmission(ctx, job.Args); err != nil {
		if errors.Is(err, errSnoozeForAnchor) {
			return river.JobSnooze(riverAnchorSnoozeInterval)
		}
		if isTerminalHandled(err) {
			return river.JobCancel(err)
		}
		return err
	}
	return nil
}

func (w *GradeSubmissionWorker) RunSubmission(ctx context.Context, args queue.GradeSubmissionArgs) error {
	deps := w.Deps
	procToken := uuid.NewString()

	claimed, err := w.claimSubmission(ctx, args.SubmissionID, args.RunID, procToken)
	if err != nil || claimed == nil {
		return err
	}
	q := sqlcgen.New(deps.Pool)
	initBatch, err := q.GetBatchByID(ctx, claimed.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	curPageCount := claimed.PageCount
	curPageSetID := claimed.RenderedPageSetID

	// Fast non-blocking snooze: if another submission already holds an active solve_anchor lease on QueueAnchor,
	// release the QueueDefault worker slot immediately before rendering PDFs so unrelated batches never starve.
	if deps.RiverClient != nil && needsSolveBeforeGradeLive(ctx, q, initBatch) {
		leaseDur := deps.SolveLeaseDuration
		if leaseDur <= 0 {
			leaseDur = SolveLeaseDuration
		}
		initDS := ParseDraftStandard(initBatch.DraftStandard)
		if initDS != nil && initDS.Status == "needs_confirmation" {
			_, _ = w.updateSubmissionState(ctx, claimed.ID, procToken, "grading", "批次定锚待教师确认，请核对草稿标准后继续批改", nil, curPageCount, curPageSetID)
			return errSnoozeForAnchor
		}
		if IsSolveLeaseActive(initDS, time.Now().UTC(), leaseDur) {
			_, _ = w.updateSubmissionState(ctx, claimed.ID, procToken, "grading", "正在等待同批首卷完成独立定锚", nil, curPageCount, curPageSetID)
			return errSnoozeForAnchor
		}
	}

	updateState := func(status, progress string, errPtr *string, pageCnt int32, pageSet *string) (*sqlcgen.UpdateSubmissionStateRow, error) {
		return w.updateSubmissionState(ctx, claimed.ID, procToken, status, progress, errPtr, pageCnt, pageSet)
	}

	var writtenCropped, writtenSlices []string
	usage := make(gradeUsage)
	failAndCleanup := func(runErr error) error {
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if len(usage) > 0 && !errors.Is(runErr, errSnoozeForAnchor) && !errors.Is(runErr, ErrDraftNeedsConfirmation) {
			_ = usage.persist(cCtx, deps.Pool, initBatch.OwnerID)
		}
		for _, k := range append(writtenCropped, writtenSlices...) {
			_ = deps.Store.Delete(cCtx, k)
		}
		if errors.Is(runErr, errSnoozeForAnchor) || errors.Is(runErr, ErrDraftNeedsConfirmation) {
			return runErr
		}
		// Transient infrastructure/lock/context/upstream-stream errors leave submission for River retry & ErrorHandler terminal fallback.
		if pgTransientLockCode(runErr) != "" || errors.Is(runErr, context.Canceled) {
			return runErr
		}
		if deps.RiverClient != nil && agent.IsTransientError(runErr) {
			_, _ = w.updateSubmissionState(cCtx, claimed.ID, procToken, "grading", "上游连接波动，正在自动退避重试…", nil, curPageCount, curPageSetID)
			return runErr
		}
		errMsg := TruncateRunes(SanitizeDiagnosticText(runErr.Error()), 4000)
		saved, uerr := w.updateSubmissionState(cCtx, claimed.ID, procToken, "failed", "", &errMsg, curPageCount, curPageSetID)
		if uerr != nil {
			return runErr
		}
		if saved != nil {
			return wrapTerminalHandled(runErr)
		}
		return nil
	}

	var rendered []RenderedPageMeta
	var docPageIDByPage map[int]string
	var subAfterRender *sqlcgen.UpdateSubmissionStateRow
	if reusedPages, reusedIDs, ok := w.tryReuseRenderedPagesForRun(ctx, q, claimed.ID, args.RunID, curPageSetID, curPageCount); ok {
		rendered = reusedPages
		docPageIDByPage = reusedIDs
		subAfterRender, err = updateState("grading", "原卷已就绪，准备批改", nil, curPageCount, curPageSetID)
		if err != nil {
			return failAndCleanup(err)
		}
		if subAfterRender == nil {
			return nil
		}
	} else {
		pageSetToken := formatRunPageSetToken(args.RunID, procToken)
		_, _ = updateState("grading", "正在渲染原卷", nil, curPageCount, curPageSetID)
		var renderedKeys []string
		rendered, renderedKeys, err = RenderSourcesToSubmissionStore(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageSetToken, claimed.SourceFiles, deps.Logger)
		if err != nil {
			for _, k := range renderedKeys {
				_ = deps.Store.Delete(context.Background(), k)
			}
			return failAndCleanup(err)
		}
		rendered, err = w.maybeAutoSortRenderedPages(ctx, claimed, initBatch, pageSetToken, rendered)
		if err != nil {
			for _, k := range renderedKeys {
				_ = deps.Store.Delete(context.Background(), k)
			}
			return failAndCleanup(err)
		}

		docPageIDByPage, err = w.persistSubmissionPages(ctx, claimed.ID, pageSetToken, rendered)
		if err != nil {
			for _, k := range renderedKeys {
				_ = deps.Store.Delete(context.Background(), k)
			}
			return failAndCleanup(err)
		}
		subAfterRender, err = updateState("grading", "原卷渲染完成，准备批改", nil, int32(len(rendered)), &pageSetToken)
		if err != nil {
			for _, k := range renderedKeys {
				_ = deps.Store.Delete(context.Background(), k)
			}
			return failAndCleanup(err)
		}
		if subAfterRender == nil {
			deps.RemoveSubmissionPages(context.Background(), claimed.ID, &pageSetToken, int32(len(rendered)))
			return nil
		}
		// Commit succeeded with new page set; update mutable trackers BEFORE removing old pages!
		oldPageSetID, oldPageCount := curPageSetID, curPageCount
		curPageCount = int32(len(rendered))
		newSetCopy := pageSetToken
		curPageSetID = &newSetCopy
		deps.RemoveSubmissionPages(context.WithoutCancel(ctx), claimed.ID, oldPageSetID, oldPageCount)
	}

	pages := make([]agent.PageImage, 0, len(rendered))
	pageKeys := make(map[int]string, len(rendered))
	for _, rp := range rendered {
		data := rp.Base64Preview
		if initBatch.HighRes && rp.Base64Full != "" {
			data = rp.Base64Full
		}
		pages = append(pages, agent.PageImage{Page: int(rp.PageIndex), Data: data, MimeType: "image/jpeg"})
		pageKeys[int(rp.PageIndex)] = rp.FullImageKey
	}

	batch, err := w.ensureDraftStandardForGrade(ctx, *subAfterRender, initBatch, pages, procToken)
	if err != nil {
		return failAndCleanup(err)
	}
	startedWithFormal := hasFormalPaperRead(ctx, q, batch.PaperID)
	standards, err := loadBatchStandards(ctx, q, batch, startedWithFormal)
	if err != nil {
		return failAndCleanup(err)
	}
	modelCfg, err := ResolveModelConfig(ctx, q, deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "grade", true)
	if err != nil {
		return failAndCleanup(err)
	}
	promptBody := ResolveGradePromptBody(ctx, q, batch.OwnerID, batch.PromptTemplateID)
	refImages := renderBatchReferences(ctx, deps, batch.ReferenceFiles, batch.HighRes)
	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: deps.PyTools, WorkDir: deps.WorkDir, PageSourceKeys: pageKeys, Logger: deps.Logger,
		TenantID: batch.OwnerID, JobID: claimed.ID,
	})

	var answerSheetNotice *string
	detectedStudentName := ""
	merged, err := GradeWindows(ctx, GradingInput{
		Engine: deps.Engine, Ask: deps.AskOverride, Config: *modelCfg,
		PromptCacheKey: "hb:grade:" + batch.ID, Pages: pages, References: refImages,
		Questions: standards, ReferenceText: batch.ReferenceText, Instructions: batch.Instructions,
		PromptBody: promptBody, HighRes: batch.HighRes, Tools: tools, ExecuteTool: execTool,
		OnMeta: func(m *AIMeta) {
			usage.add("grade", m)
		},
		OnAnswerSheetDetected: func(notice string) {
			if answerSheetNotice == nil && notice != "" {
				n := notice
				answerSheetNotice = &n
			}
		},
		OnDetectedStudentName: func(name string) {
			if detectedStudentName == "" {
				detectedStudentName = name
			}
		},
		OnProgress: func(text string) {
			_, _ = updateState("grading", text, nil, subAfterRender.PageCount, subAfterRender.RenderedPageSetID)
		},
	})
	if err != nil {
		return failAndCleanup(err)
	}

	croppedByNorm := make(map[string]string)
	if !startedWithFormal {
		for k, row := range merged {
			if row.Verdict == "correct" || row.FigureBBox == nil {
				continue
			}
			pg := row.Page
			if row.FigurePage != nil {
				pg = *row.FigurePage
			}
			figKey := fmt.Sprintf("mistakes/cropped/%s-%s-%s.jpg", claimed.ID, safeKeySegment(row.QuestionNo), uuid.NewString())
			if ok, cropErr := CropFigureZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys[pg], *row.FigureBBox, figKey, deps.Logger); cropErr != nil {
				return failAndCleanup(cropErr)
			} else if ok {
				writtenCropped = append(writtenCropped, figKey)
				croppedByNorm[k] = figKey
			}
		}
	}

	preRows, _ := ReconcileGradesWithAudit(merged, standards, startedWithFormal)
	recheckByNorm, recheckMetasByNorm, recheckAuditByNorm := w.runAdversarialRechecks(
		ctx, batch, *subAfterRender, preRows, standards, startedWithFormal,
		promptBody, refImages, tools, execTool, procToken,
	)
	for _, row := range merged {
		usage.add("grade", row.AIMeta)
	}
	for _, ms := range recheckMetasByNorm {
		for _, m := range ms {
			usage.add("recheck", m)
		}
	}

	sliceKeyByNorm := make(map[string]string)
	for _, row := range preRows {
		k := gradedRowMapKey(row)
		effStatus := row.Status
		if incompleteRecheckMessage(recheckAuditByNorm[k]) != "" {
			effStatus = "needs_review"
		}
		if rc, ok := recheckByNorm[k]; ok && rc.Recheck.Status == "pending" {
			effStatus = "needs_review"
		}
		if !ShouldPersistAnswerSlice(row.Verdict, effStatus, ExtractResultPositionWarning(row) != "", false) {
			continue
		}
		if len(row.AnswerRegions) == 0 && row.AnchorY == nil {
			continue
		}
		sliceLabel := row.QuestionNo
		if row.PaperItemID != "" {
			sliceLabel = row.QuestionNo + "-" + row.PaperItemID[:min(8, len(row.PaperItemID))]
		}
		sliceKey := BuildAnswerSliceKey(claimed.ID, sliceLabel)
		if ok, cropErr := CropAnswerSliceZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys, row.AnswerRegions, row.Page, row.AnchorY, sliceKey, deps.Logger); cropErr != nil {
			return failAndCleanup(cropErr)
		} else if ok {
			writtenSlices = append(writtenSlices, sliceKey)
			sliceKeyByNorm[k] = sliceKey
		}
	}

	saved, err := w.persistGradedSubmissionTx(ctx, persistGradeInput{
		subID: claimed.ID, batchID: batch.ID, procToken: procToken,
		startedWithFormal: startedWithFormal, initPaperID: batch.PaperID,
		initStandards: standards, merged: merged,
		recheckByNorm: recheckByNorm, recheckMetasByNorm: recheckMetasByNorm,
		recheckAuditByNorm: recheckAuditByNorm,
		croppedByNorm:      croppedByNorm, sliceKeyByNorm: sliceKeyByNorm,
		docPageIDByPage: docPageIDByPage, answerSheetNotice: answerSheetNotice,
		detectedStudentName: detectedStudentName,
	})
	if err != nil {
		return failAndCleanup(err)
	}
	if saved == nil {
		for _, k := range append(writtenCropped, writtenSlices...) {
			_ = deps.Store.Delete(context.Background(), k)
		}
		return nil
	}
	_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
		Type: "submission", BatchID: saved.Submission.BatchID, SubmissionID: saved.Submission.ID,
		Status: saved.Submission.Status, ProgressText: saved.Submission.ProgressText, PageCount: saved.Submission.PageCount,
	})
	if saved.OldExportKey != nil {
		_ = deps.Store.Delete(ctx, *saved.OldExportKey)
	}
	if saved.OldExportDetailedKey != nil {
		_ = deps.Store.Delete(ctx, *saved.OldExportDetailedKey)
	}
	for _, k := range writtenCropped {
		if !saved.UsedCroppedKeys[k] {
			_ = deps.Store.Delete(ctx, k)
		}
	}
	for _, k := range writtenSlices {
		if !saved.UsedSliceKeys[k] {
			_ = deps.Store.Delete(ctx, k)
		}
	}
	CleanupRetiredAssets(ctx, deps.Pool, deps.Store, saved.RetiredSliceKeys, saved.RetiredFigureKeys, saved.RetiredCorrectionKeys)
	_ = ReconcileBatchConsensus(ctx, deps, saved.Submission.BatchID)
	return nil
}

// Report invalidation updates the batch on submission and result writes.
// Discover the parent without locking, then follow batches -> submissions -> results.
func lockSubmissionForWrite(ctx context.Context, q *sqlcgen.Queries, id string) (sqlcgen.Submission, error) {
	snapshot, err := q.GetSubmissionByID(ctx, id)
	if err != nil {
		return sqlcgen.Submission{}, err
	}
	if _, err := q.LockBatchByID(ctx, snapshot.BatchID); err != nil {
		return sqlcgen.Submission{}, err
	}
	live, err := q.LockSubmissionByID(ctx, id)
	if err == nil && live.BatchID != snapshot.BatchID {
		return sqlcgen.Submission{}, pgx.ErrNoRows
	}
	return live, err
}

func (w *GradeSubmissionWorker) claimSubmission(ctx context.Context, subID, runID, procToken string) (*sqlcgen.UpdateSubmissionClaimRow, error) {
	var out *sqlcgen.UpdateSubmissionClaimRow
	err := runTxWithLockRetry(ctx, w.Deps.Pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		out = nil
		live, err := lockSubmissionForWrite(ctx, q, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if (live.Status != "queued" && live.Status != "grading") || derefStr(live.GradingRunID) != runID {
			return nil
		}
		claimed, err := q.UpdateSubmissionClaim(ctx, sqlcgen.UpdateSubmissionClaimParams{
			ID: live.ID, ProcessingToken: &procToken, UpdatedAt: NextMonotonicTime(live.UpdatedAt),
		})
		if err != nil {
			return err
		}
		out = &claimed
		return nil
	})
	return out, err
}

func (w *GradeSubmissionWorker) updateSubmissionState(
	ctx context.Context, subID, expectedToken, status, progress string, errPtr *string, pageCnt int32, pageSet *string,
) (*sqlcgen.UpdateSubmissionStateRow, error) {
	var out *sqlcgen.UpdateSubmissionStateRow
	err := runTxWithLockRetry(ctx, w.Deps.Pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		out = nil
		live, err := lockSubmissionForWrite(ctx, q, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if derefStr(live.ProcessingToken) != expectedToken {
			return nil
		}
		nextToken := &expectedToken
		if status == "failed" {
			nextToken = nil
		}
		saved, err := q.UpdateSubmissionState(ctx, sqlcgen.UpdateSubmissionStateParams{
			ID: live.ID, Status: status, ProgressText: progress, Error: errPtr,
			PageCount: pageCnt, RenderedPageSetID: pageSet, ProcessingToken: nextToken,
			UpdatedAt: NextMonotonicTime(live.UpdatedAt),
		})
		if err != nil {
			return err
		}
		out = &saved
		return nil
	})
	if err != nil || out == nil {
		return nil, err
	}
	_ = PublishBatchEvent(ctx, w.Deps.Pool, BatchEventPayload{
		Type: "submission", BatchID: out.BatchID, SubmissionID: out.ID,
		Status: out.Status, ProgressText: out.ProgressText, PageCount: out.PageCount,
	})
	return out, nil
}

func (w *GradeSubmissionWorker) persistSubmissionPages(ctx context.Context, subID, pageSetID string, pages []RenderedPageMeta) (map[int]string, error) {
	var idMap map[int]string
	err := runTxWithLockRetry(ctx, w.Deps.Pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		var uerr error
		idMap, uerr = UpsertSubmissionDocumentPagesTx(ctx, q, subID, pageSetID, pages, NextMonotonicTime())
		return uerr
	})
	return idMap, err
}
