package grader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// RegradeQuestionWorker executes "regrade_question" River jobs on QueueDefault.
type RegradeQuestionWorker struct {
	river.WorkerDefaults[queue.RegradeQuestionArgs]
	Deps *WorkerDeps
}

func (w *RegradeQuestionWorker) Work(ctx context.Context, job *river.Job[queue.RegradeQuestionArgs]) error {
	if w.Deps == nil || w.Deps.Pool == nil {
		return errors.New("regrade_question worker dependencies not configured")
	}
	if err := w.RunRegrade(ctx, job.Args); err != nil {
		if isTerminalHandled(err) {
			return river.JobCancel(err)
		}
		return err
	}
	return nil
}

func (w *RegradeQuestionWorker) RunRegrade(ctx context.Context, args queue.RegradeQuestionArgs) error {
	deps := w.Deps
	q := sqlcgen.New(deps.Pool)

	row, err := q.GetQuestionResultByID(ctx, args.ResultID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	if row.Status != "regrading" {
		return nil
	}
	var opts RegradeOptions
	hasOpts := len(row.RegradeOptions) > 0 && string(row.RegradeOptions) != "null"
	if hasOpts {
		_ = json.Unmarshal(row.RegradeOptions, &opts)
	}
	activeReqID := derefStr(opts.RequestID)
	if args.RequestID != activeReqID {
		return nil
	}
	sub, err := q.GetSubmissionByID(ctx, row.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	batch, err := q.GetBatchByID(ctx, sub.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}

	var writtenCropped, writtenSlice *string
	usage := make(gradeUsage)
	failRegrade := func(runErr error) error {
		reason := runErr.Error()
		// Billed calls survive a failed crop, cancelled job, or rolled-back commit.
		if len(usage) > 0 {
			usageCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := usage.persist(usageCtx, deps.Pool, batch.OwnerID)
			cancel()
			if err != nil {
				runErr = errors.Join(runErr, fmt.Errorf("record regrade usage: %w", err))
			}
		}
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if writtenCropped != nil {
			_ = deps.Store.Delete(cCtx, *writtenCropped)
		}
		if writtenSlice != nil {
			_ = deps.Store.Delete(cCtx, *writtenSlice)
		}
		if pgTransientLockCode(runErr) != "" || errors.Is(runErr, context.Canceled) {
			return runErr
		}
		if deps.RiverClient != nil && agent.IsTransientError(runErr) {
			return runErr
		}
		if ferr := FailRegradeTx(cCtx, deps.Pool, deps.Store, row.ID, activeReqID, reason); ferr == nil {
			return wrapTerminalHandled(runErr)
		}
		return runErr
	}

	if !canRegradeRow(ctx, q, batch.PaperID, row) {
		return failRegrade(errors.New(InconsistentStandardMsg))
	}

	var rowPages []int
	_ = json.Unmarshal(row.Pages, &rowPages)
	var rowAIMeta *AIMeta
	if len(row.AiMeta) > 0 && string(row.AiMeta) != "null" {
		var am AIMeta
		if json.Unmarshal(row.AiMeta, &am) == nil {
			rowAIMeta = &am
		}
	}
	pageKnown := !IsUnlocatedMissedResult(rowAIMeta, row.TeacherOverridden, row.AnchorY, row.Score, row.Verdict, rowPages, row.Comment)
	effInstr, effTplID := args.Instructions, args.PromptTemplateID
	if hasOpts {
		effInstr, effTplID = opts.Instructions, opts.PromptTemplateID
	}

	anchorPages := make(map[int]bool)
	if pageKnown {
		anchorPages[int(row.Page)] = true
		for _, p := range rowPages {
			anchorPages[p] = true
		}
	}
	pageKeys := make(map[int]string, sub.PageCount)
	cumulativeBytes := 0
	loadPages := func(lctx context.Context, pageNums []int) ([]agent.PageImage, error) {
		windowBytes := 0
		loaded := make([]agent.PageImage, 0, len(pageNums))
		for _, n := range pageNums {
			if err := lctx.Err(); err != nil {
				return nil, err
			}
			wantsFull := batch.HighRes || anchorPages[n]
			preferFull := wantsFull && windowBytes < RegradeWindowFullBudget && cumulativeBytes < RegradeTotalFullBudget
			res := "preview"
			if preferFull {
				res = "full"
			}
			key, buf, err := deps.ReadSubmissionPageBytes(lctx, sub.ID, sub.RenderedPageSetID, n, res)
			if err != nil {
				return nil, err
			}
			if preferFull && (windowBytes+len(buf) > RegradeWindowFullBudget || cumulativeBytes+len(buf) > RegradeTotalFullBudget) {
				if prevKey, prev, perr := deps.ReadSubmissionPageBytes(lctx, sub.ID, sub.RenderedPageSetID, n, "preview"); perr == nil && len(prev) < len(buf) {
					key, buf = prevKey, prev
				}
			}
			if windowBytes+len(buf) > RegradeWindowHardMaxBytes {
				return nil, errors.New("单题重批单次加载原卷图片超出 20MB 安全上限，已转人工复核")
			}
			pageKeys[n] = key
			windowBytes += len(buf)
			cumulativeBytes += len(buf)
			loaded = append(loaded, agent.PageImage{Page: n, Data: base64.StdEncoding.EncodeToString(buf), MimeType: "image/jpeg"})
		}
		return loaded, nil
	}

	hasFormal := hasFormalPaperRead(ctx, q, batch.PaperID)
	standards, err := loadBatchStandards(ctx, q, batch, hasFormal)
	if err != nil {
		return failRegrade(err)
	}
	tplID := batch.PromptTemplateID
	if effTplID != nil {
		tplID = effTplID
	}
	promptBody := ResolveGradePromptBody(ctx, q, batch.OwnerID, tplID)
	combinedInstr := joinNonEmptyLines(strings.TrimSpace(batch.Instructions), strings.TrimSpace(effInstr))
	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: deps.PyTools, WorkDir: deps.WorkDir, PageSourceKeys: pageKeys, Logger: deps.Logger,
		TenantID: batch.OwnerID, JobID: sub.ID,
	})
	refImages := renderBatchReferences(ctx, deps, batch.ReferenceFiles, batch.HighRes)

	var regradeNotice *string
	pageCount := int(sub.PageCount)
	expMax := row.MaxScore
	rowSlotID := firstNonEmpty(derefStr(row.PaperItemID), derefStr(row.PaperQuestionID))
	realStandard := MatchStandardBySlot(rowSlotID, row.QuestionNo, standards)
	scopedStandards := standards
	if realStandard != nil && hasDuplicateStandardNos(standards) {
		scopedStandards = []StandardItem{*realStandard}
	}
	var graded *GradedQuestion
	if opts.RecheckOnly {
		graded, err = restorePrimary(row)
		if err != nil {
			return failRegrade(err)
		}
		var storedEvRaw []byte
		_ = deps.Pool.QueryRow(ctx, `SELECT review_evidence FROM question_results WHERE id = $1`, row.ID).Scan(&storedEvRaw)
		applyStoredReviewEvidence(graded, storedEvRaw)
		*graded = EnforceSafetyGates(*graded, realStandard)
		for _, n := range graded.Pages {
			pageKeys[n] = SubmissionPageKey(submissionSetID(sub.ID, sub.RenderedPageSetID), n, "full")
		}
	} else {
		modelCfg, err := ResolveModelConfig(ctx, q, deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "grade", true)
		if err != nil {
			return failRegrade(err)
		}
		graded, err = RegradeSingleQuestion(ctx, GradingInput{
			Engine: deps.Engine, Ask: deps.AskOverride, Config: *modelCfg,
			PromptCacheKey: "hb:regrade:" + batch.ID + ":" + firstNonEmpty(rowSlotID, NormalizeQuestionNo(row.QuestionNo)),
			References: refImages, Questions: scopedStandards, CalibrationExamples: opts.CalibrationExamples,
			ReferenceText: batch.ReferenceText, Instructions: combinedInstr, PromptBody: promptBody,
			HighRes: true, Tools: tools, ExecuteTool: execTool,
			OnMeta: func(meta *AIMeta) { usage.add("grade", meta) },
			OnAnswerSheetDetected: func(n string) {
				if regradeNotice == nil && n != "" {
					cp := n
					regradeNotice = &cp
				}
			},
		}, RegradeTarget{
			QuestionNo: row.QuestionNo, Page: int(row.Page), Pages: rowPages,
			PageKnown: &pageKnown, PageCount: &pageCount, ExpectedMaxScore: &expMax, LoadPages: loadPages,
		})
		if err != nil {
			return failRegrade(err)
		}

		// Also support Ask implementations returning usage on the result only.
		usage.add("grade", graded.AIMeta)
		*graded = CheckStandardWithFallbackMax(*graded, realStandard, &row.MaxScore)
	}
	if rowSlotID != "" {
		graded.PaperItemID = rowSlotID
	} else if realStandard != nil && realStandard.PaperItemID != "" {
		graded.PaperItemID = realStandard.PaperItemID
	}
	batch.Instructions = combinedInstr
	worker := GradeSubmissionWorker{Deps: deps}
	key := gradedRowMapKey(*graded)
	entries, metas, audits := worker.runAdversarialRechecks(ctx, batch, sqlcgen.UpdateSubmissionStateRow{
		ID: sub.ID, PageCount: sub.PageCount, RenderedPageSetID: sub.RenderedPageSetID,
	}, []GradedQuestion{*graded}, standards, hasFormal, promptBody, refImages, tools, execTool, "")
	for _, meta := range metas[key] {
		usage.add("recheck", meta)
	}
	graded.AIMeta = attachRecheckMetas(graded.AIMeta, metas[key], sub.ID, key)
	if entries[key].Recheck != nil && !entries[key].Recheck.Agreed || incompleteRecheckMessage(audits[key]) != "" {
		graded.Status = "needs_review"
	}
	if !hasFormal && graded.Verdict != "correct" && graded.FigureBBox != nil {
		pg := graded.Page
		if graded.FigurePage != nil {
			pg = *graded.FigurePage
		}
		figKey := fmt.Sprintf("mistakes/cropped/%s-%s-%s.jpg", sub.ID, safeKeySegment(row.QuestionNo), uuid.NewString())
		if ok, cropErr := CropFigureZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys[pg], *graded.FigureBBox, figKey, deps.Logger); cropErr != nil {
			return failRegrade(cropErr)
		} else if ok {
			writtenCropped = &figKey
		}
	}
	if !opts.RecheckOnly && ShouldPersistAnswerSlice(graded.Verdict, graded.Status, ExtractResultPositionWarning(*graded) != "", false) &&
		(len(graded.AnswerRegions) > 0 || graded.AnchorY != nil) {
		sk := BuildAnswerSliceKey(sub.ID, row.QuestionNo)
		if ok, cropErr := CropAnswerSliceZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys, graded.AnswerRegions, graded.Page, graded.AnchorY, sk, deps.Logger); cropErr != nil {
			return failRegrade(cropErr)
		} else if ok {
			writtenSlice = &sk
		}
	}

	if err := w.commitRegradeTx(ctx, regradeCommitInput{
		batchID: batch.ID, subID: sub.ID, rowID: row.ID, activeReqID: activeReqID,
		ownerID: batch.OwnerID, usage: usage, entry: entries[key], audit: audits[key],
		graded: graded, writtenCropped: writtenCropped, writtenSlice: writtenSlice, regradeNotice: regradeNotice,
	}); err != nil {
		return failRegrade(err)
	}
	return nil
}
