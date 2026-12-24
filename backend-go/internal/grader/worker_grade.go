package grader

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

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
		return river.JobCancel(err)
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
		return err
	}
	updateState := func(status, progress string, errPtr *string, pageCnt int32, pageSet *string) (*sqlcgen.UpdateSubmissionStateRow, error) {
		return w.updateSubmissionState(ctx, claimed.ID, procToken, status, progress, errPtr, pageCnt, pageSet)
	}

	var writtenCropped, writtenSlices []string
	failAndCleanup := func(runErr error) error {
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, k := range append(writtenCropped, writtenSlices...) {
			_ = deps.Store.Delete(cCtx, k)
		}
		errMsg := TruncateRunes(SanitizeDiagnosticText(runErr.Error()), 4000)
		if saved, _ := w.updateSubmissionState(cCtx, claimed.ID, procToken, "failed", "", &errMsg, claimed.PageCount, claimed.RenderedPageSetID); saved != nil {
			return runErr
		}
		return nil
	}

	_, _ = updateState("grading", "正在渲染原卷", nil, claimed.PageCount, claimed.RenderedPageSetID)
	rendered, renderedKeys, err := RenderSourcesToSubmissionStore(ctx, deps.PyTools, deps.Store, deps.WorkDir, procToken, claimed.SourceFiles, deps.Logger)
	if err != nil {
		for _, k := range renderedKeys {
			_ = deps.Store.Delete(context.Background(), k)
		}
		return failAndCleanup(err)
	}

	docPageIDByPage, err := w.persistSubmissionPages(ctx, claimed.ID, procToken, rendered)
	if err != nil {
		return failAndCleanup(err)
	}
	subAfterRender, err := updateState("grading", "原卷渲染完成，准备批改", nil, int32(len(rendered)), &procToken)
	if err != nil || subAfterRender == nil {
		RemoveSubmissionPages(context.Background(), deps.Store, claimed.ID, &procToken, int32(len(rendered)))
		return err
	}
	RemoveSubmissionPages(ctx, deps.Store, claimed.ID, claimed.RenderedPageSetID, claimed.PageCount)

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
	})

	var answerSheetNotice *string
	merged, err := GradeWindows(ctx, GradingInput{
		Engine: deps.Engine, Ask: deps.AskOverride, Config: *modelCfg, Pages: pages, References: refImages,
		Questions: standards, ReferenceText: batch.ReferenceText, Instructions: batch.Instructions,
		PromptBody: promptBody, HighRes: batch.HighRes, Tools: tools, ExecuteTool: execTool,
		OnAnswerSheetDetected: func(notice string) {
			if answerSheetNotice == nil && notice != "" {
				n := notice
				answerSheetNotice = &n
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
			if ok, _ := CropFigureZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys[pg], *row.FigureBBox, figKey, deps.Logger); ok {
				writtenCropped = append(writtenCropped, figKey)
				croppedByNorm[k] = figKey
			}
		}
	}

	preRows := ReconcileGrades(merged, standards)
	recheckByNorm, recheckMetasByNorm := w.runAdversarialRechecks(
		ctx, batch, *subAfterRender, preRows, standards, startedWithFormal,
		promptBody, refImages, tools, execTool, procToken,
	)

	sliceKeyByNorm := make(map[string]string)
	for _, row := range preRows {
		k := NormalizeQuestionNo(row.QuestionNo)
		effStatus := row.Status
		if rc, ok := recheckByNorm[k]; ok && rc.Recheck.Status == "pending" {
			effStatus = "needs_review"
		}
		if !ShouldPersistAnswerSlice(row.Verdict, effStatus, ExtractResultPositionWarning(row) != "", false) {
			continue
		}
		if len(row.AnswerRegions) == 0 && row.AnchorY == nil {
			continue
		}
		sliceKey := BuildAnswerSliceKey(claimed.ID, row.QuestionNo)
		if ok, _ := CropAnswerSliceZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys, row.AnswerRegions, row.Page, row.AnchorY, sliceKey, deps.Logger); ok {
			writtenSlices = append(writtenSlices, sliceKey)
			sliceKeyByNorm[k] = sliceKey
		}
	}

	saved, err := w.persistGradedSubmissionTx(ctx, persistGradeInput{
		subID: claimed.ID, batchID: batch.ID, procToken: procToken,
		startedWithFormal: startedWithFormal, initPaperID: batch.PaperID,
		initStandards: standards, merged: merged,
		recheckByNorm: recheckByNorm, recheckMetasByNorm: recheckMetasByNorm,
		croppedByNorm: croppedByNorm, sliceKeyByNorm: sliceKeyByNorm,
		docPageIDByPage: docPageIDByPage, answerSheetNotice: answerSheetNotice,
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
	for _, k := range saved.RetiredSliceKeys {
		_ = deps.Store.Delete(ctx, k)
	}
	CleanupRetiredFigureKeys(ctx, q, deps.Store, saved.RetiredFigureKeys)
	CleanupRetiredCorrectionKeys(ctx, deps.Store, saved.RetiredCorrectionKeys)
	return nil
}

func (w *GradeSubmissionWorker) claimSubmission(ctx context.Context, subID, runID, procToken string) (*sqlcgen.UpdateSubmissionClaimRow, error) {
	tx, err := w.Deps.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockSubmissionByID(ctx, subID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	if (live.Status != "queued" && live.Status != "grading") || derefStr(live.GradingRunID) != runID {
		return nil, nil
	}
	claimed, err := q.UpdateSubmissionClaim(ctx, sqlcgen.UpdateSubmissionClaimParams{
		ID: live.ID, ProcessingToken: &procToken, UpdatedAt: NextMonotonicTime(live.UpdatedAt),
	})
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &claimed, nil
}

func (w *GradeSubmissionWorker) updateSubmissionState(
	ctx context.Context, subID, expectedToken, status, progress string, errPtr *string, pageCnt int32, pageSet *string,
) (*sqlcgen.UpdateSubmissionStateRow, error) {
	tx, err := w.Deps.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockSubmissionByID(ctx, subID)
	if err != nil || derefStr(live.ProcessingToken) != expectedToken {
		return nil, nil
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
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	_ = PublishBatchEvent(ctx, w.Deps.Pool, BatchEventPayload{
		Type: "submission", BatchID: saved.BatchID, SubmissionID: saved.ID,
		Status: saved.Status, ProgressText: saved.ProgressText, PageCount: saved.PageCount,
	})
	return &saved, nil
}

func (w *GradeSubmissionWorker) persistSubmissionPages(ctx context.Context, subID, pageSetID string, pages []RenderedPageMeta) (map[int]string, error) {
	tx, err := w.Deps.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	idMap, err := UpsertSubmissionDocumentPagesTx(ctx, q, subID, pageSetID, pages, NextMonotonicTime())
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return idMap, nil
}
