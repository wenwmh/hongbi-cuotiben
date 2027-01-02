package grading

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func draftQuestionContentEqual(a, b DraftStandardQuestion) bool {
	if a.Kind != b.Kind || a.MaxScore != b.MaxScore ||
		strings.TrimSpace(a.StemLatex) != strings.TrimSpace(b.StemLatex) ||
		strings.TrimSpace(a.AnswerLatex) != strings.TrimSpace(b.AnswerLatex) ||
		strings.TrimSpace(a.AnalysisLatex) != strings.TrimSpace(b.AnalysisLatex) ||
		len(a.Rubric) != len(b.Rubric) {
		return false
	}
	for i := range a.Rubric {
		if a.Rubric[i].Step != b.Rubric[i].Step || a.Rubric[i].Points != b.Rubric[i].Points || a.Rubric[i].Rule != b.Rubric[i].Rule {
			return false
		}
	}
	return true
}

type confirmDraftStandardReq struct {
	ExpectedUpdatedAt  *string  `json:"expectedUpdatedAt"`
	RegradeQuestionNos []string `json:"regradeQuestionNos"`
}

type confirmDraftStandardResp struct {
	BatchView
	WokenSubmissions int `json:"wokenSubmissions"`
	RegradedCount    int `json:"regradedCount"`
}

func (s *Service) handleConfirmDraftStandard(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req confirmDraftStandardReq
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if req.ExpectedUpdatedAt != nil && (strings.TrimSpace(*req.ExpectedUpdatedAt) == "" || len(*req.ExpectedUpdatedAt) > 64) {
		return errBadRequest("数据校验失败")
	}
	if len(req.RegradeQuestionNos) > 200 {
		return errBadRequest("单次最多指定 200 个重批题号")
	}
	wantRegradeNos := make(map[string]bool, len(req.RegradeQuestionNos))
	for _, rawNo := range req.RegradeQuestionNos {
		tr := strings.TrimSpace(rawNo)
		if tr == "" || len([]rune(tr)) > 64 || !noNul(tr) {
			return errBadRequest("数据校验失败")
		}
		wantRegradeNos[normalizeQuestionNo(tr)] = true
	}

	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}

	type confirmOut struct {
		batch         sqlcgen.Batch
		woken         int
		regradedIDs   []string
		queuedSubs    []queuedSubmission
		oldExportKeys []string
		retiredFigs   []string
		retiredCorrs  []string
	}
	aiLimitTaken := false
	out, err := withTransientRetry(r.Context(), func() (confirmOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return confirmOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return confirmOut{}, errNotFound("记录不存在")
			}
			return confirmOut{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return confirmOut{}, err
		}
		if err := checkBatchNotPublishedOrReturnedTx(
			r.Context(), tx, live,
			"当前批次已发布成绩，请先撤回发布后再确认草稿标准",
			"当前批次已有发还给学生的答卷，无法确认草稿标准",
		); err != nil {
			return confirmOut{}, err
		}
		if isSolveLeaseActive(live.DraftStandard, s.now()) {
			return confirmOut{}, errConflict("正在自动求解批次草稿标准，请等待完成后再确认")
		}
		ds := parseDraftStandard(live.DraftStandard)
		if ds == nil || len(ds.Questions) == 0 {
			return confirmOut{}, errConflict("当前批次尚无草稿标准可确认")
		}
		if req.ExpectedUpdatedAt != nil && ds.UpdatedAt != *req.ExpectedUpdatedAt {
			return confirmOut{}, errConflict("批次草稿标准刚刚已被修改，请刷新核对后再确认")
		}
		for _, dq := range ds.Questions {
			if domainpolicy.HasUnresolvedWarning(dq.AnalysisLatex, nil) {
				return confirmOut{}, errConflict("草稿标准仍含冲突待核或未验算警告标记，请先人工核清并移除标记后再确认")
			}
		}

		var prevTimes []time.Time
		if pt, pErr := parseISO(ds.UpdatedAt); pErr == nil {
			prevTimes = append(prevTimes, pt)
		}
		if ds.GeneratedAt != nil {
			if gt, gErr := parseISO(*ds.GeneratedAt); gErr == nil {
				prevTimes = append(prevTimes, gt)
			}
		}
		ts := nextUpdatedAt(s.now(), prevTimes...)
		tsStr := formatTime(ts)

		confirmedQs := make([]DraftStandardQuestion, len(ds.Questions))
		for i, dq := range ds.Questions {
			dq.TeacherConfirmed = true
			confirmedQs[i] = dq
		}
		nextDS := DraftStandard{
			Status:             "ready",
			SourceSubmissionID: ds.SourceSubmissionID,
			GeneratedAt:        ds.GeneratedAt,
			UpdatedAt:          tsStr,
			Questions:          confirmedQs,
		}
		savedBatch, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers,
			DraftStandard: mustJSON(nextDS),
		})
		if err != nil {
			return confirmOut{}, err
		}
		if err := publishBatchDraftEventTx(r.Context(), tx, savedBatch.ID, "ready", "教师已确认批次草稿标准"); err != nil {
			return confirmOut{}, err
		}

		lockedSubs, err := qtx.LockSubmissionsByBatchID(r.Context(), savedBatch.ID)
		if err != nil {
			return confirmOut{}, err
		}
		woken, queuedSubs, err := s.wakeWaitingDraftSubmissionsTx(r.Context(), tx, qtx, savedBatch, lockedSubs, ts)
		if err != nil {
			return confirmOut{}, err
		}

		var regradedIDs, oldExports, retiredFigs, retiredCorrs []string
		if len(wantRegradeNos) > 0 {
			regradedIDs, oldExports, retiredFigs, retiredCorrs, err = s.regradeDraftConfirmedQuestionsTx(
				r.Context(), tx, qtx, actor, savedBatch, lockedSubs, wantRegradeNos, ts, &aiLimitTaken,
			)
			if err != nil {
				return confirmOut{}, err
			}
		}

		if err := tx.Commit(r.Context()); err != nil {
			return confirmOut{}, err
		}
		return confirmOut{
			batch: savedBatch, woken: woken, regradedIDs: regradedIDs,
			queuedSubs: queuedSubs, oldExportKeys: oldExports,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs,
		}, nil
	})
	if err != nil {
		return err
	}

	for _, qs := range out.queuedSubs {
		s.cleanupQueuedSubmission(qs)
	}
	if len(out.regradedIDs) > 0 {
		s.InvalidateUndoResults(out.regradedIDs)
	}
	bg := context.Background()
	if len(out.oldExportKeys) > 0 {
		s.deleteUnreferenced(bg, out.oldExportKeys)
	}
	s.cleanupRetiredAssets(bg, out.retiredFigs, out.retiredCorrs, nil, []string{b.OwnerID})

	var meta assessmentMeta
	_ = s.loadAssessment(r.Context(), out.batch.ID, &meta)
	bv := s.maskAutoDraftBatch(r.Context(), out.batch)
	bv.assessmentMeta = meta
	s.bridge.WriteJSON(w, http.StatusOK, confirmDraftStandardResp{
		BatchView:        bv,
		WokenSubmissions: out.woken,
		RegradedCount:    len(out.regradedIDs),
	})
	return nil
}

func (s *Service) wakeWaitingDraftSubmissionsTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	batch sqlcgen.Batch,
	lockedSubs []sqlcgen.Submission,
	ts time.Time,
) (int, []queuedSubmission, error) {
	tag, err := tx.Exec(ctx, `
		UPDATE river_job
		SET state = 'available', scheduled_at = $2
		WHERE kind = 'grade_submission'
		  AND state IN ('scheduled', 'retryable')
		  AND args->>'batchId' = $1`, batch.ID, ts)
	if err != nil {
		return 0, nil, err
	}
	woken := int(tag.RowsAffected())
	var queuedOut []queuedSubmission
	for _, sub := range lockedSubs {
		if sub.Status == "queued" {
			var hasJob bool
			if qErr := tx.QueryRow(ctx, `
				SELECT EXISTS (
					SELECT 1 FROM river_job
					WHERE kind = 'grade_submission'
					  AND state IN ('available', 'pending', 'running', 'retryable', 'scheduled')
					  AND args->>'submissionId' = $1
				)`, sub.ID).Scan(&hasJob); qErr != nil {
				return 0, nil, qErr
			}
			if !hasJob {
				if err := s.enqueueGradeSubmissionTx(ctx, tx, sub); err != nil {
					return 0, nil, err
				}
				woken++
			}
			continue
		}
		if sub.Status == "failed" && strings.Contains(derefStr(sub.Error), "共享标准定锚") {
			qs, qErr := s.queueSubmissionTx(ctx, tx, batch, sub.ID, runOptions{failedOnly: true, allowDuplicates: true})
			if qErr != nil {
				return 0, nil, qErr
			}
			if qs.sub != nil {
				queuedOut = append(queuedOut, qs)
				woken++
			}
		}
	}
	return woken, queuedOut, nil
}

func (s *Service) regradeDraftConfirmedQuestionsTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	actor Actor,
	batch sqlcgen.Batch,
	lockedSubs []sqlcgen.Submission,
	wantNos map[string]bool,
	ts time.Time,
	aiLimitTaken *bool,
) ([]string, []string, []string, []string, error) {
	isOnline, err := isBatchOnlineTx(ctx, tx, batch.ID)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	var isRet func(sqlcgen.Submission) bool
	if isOnline {
		isRet = buildReturnedStudentCheckerTx(ctx, qtx, batch)
	}
	subByID := make(map[string]sqlcgen.Submission, len(lockedSubs))
	var candIDs []string
	for _, sub := range lockedSubs {
		if sub.Status != "done" || (isOnline && isRet != nil && isRet(sub)) {
			continue
		}
		subByID[sub.ID] = sub
		qrs, lErr := qtx.ListQuestionResultsBySubmissionID(ctx, sub.ID)
		if lErr != nil {
			return nil, nil, nil, nil, lErr
		}
		for _, qr := range qrs {
			if qr.Status != "regrading" && wantNos[normalizeQuestionNo(qr.QuestionNo)] {
				candIDs = append(candIDs, qr.ID)
			}
		}
	}
	if len(candIDs) == 0 {
		return nil, nil, nil, nil, nil
	}
	if !*aiLimitTaken {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			return nil, nil, nil, nil, err
		}
		*aiLimitTaken = true
	}
	sort.Strings(candIDs)
	targets, err := qtx.LockQuestionResultsByIDs(ctx, candIDs)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	var savedTargets []sqlcgen.QuestionResult
	var regradedIDs []string
	affectedSubs := make(map[string]bool)
	for _, tgt := range targets {
		reqID := uuid.NewString()
		next := tgt
		next.Status = "regrading"
		next.RegradeOptions = mustJSON(RegradeOptions{RequestID: reqID})
		next.UpdatedAt = nextUpdatedAt(ts, tgt.UpdatedAt)
		savedRow, uErr := upsertQuestionResultTx(ctx, qtx, next)
		if uErr != nil {
			return nil, nil, nil, nil, uErr
		}
		if err := s.enqueueRegradeQuestionTx(ctx, tx, RegradeQuestionArgs{
			ResultID: savedRow.ID, BatchID: batch.ID, SubmissionID: savedRow.SubmissionID, RequestID: reqID,
		}); err != nil {
			return nil, nil, nil, nil, err
		}
		if err := publishResultEventTx(ctx, tx, batch.ID, savedRow); err != nil {
			return nil, nil, nil, nil, err
		}
		savedTargets = append(savedTargets, savedRow)
		regradedIDs = append(regradedIDs, savedRow.ID)
		affectedSubs[savedRow.SubmissionID] = true
	}
	subIDList := make([]string, 0, len(affectedSubs))
	for sid := range affectedSubs {
		subIDList = append(subIDList, sid)
	}
	sort.Strings(subIDList)
	var oldExports []string
	for _, sid := range subIDList {
		sub := subByID[sid]
		_, oldExp, oldExpDet, rErr := recomputeSubmissionTx(ctx, qtx, sub, nextUpdatedAt(ts, sub.UpdatedAt))
		if rErr != nil {
			return nil, nil, nil, nil, rErr
		}
		if oldExp != nil && *oldExp != "" {
			oldExports = append(oldExports, *oldExp)
		}
		if oldExpDet != nil && *oldExpDet != "" {
			oldExports = append(oldExports, *oldExpDet)
		}
	}
	var retiredFigs, retiredCorrs []string
	if err := revokeTeacherAndStudentMistakesForSubResultsTx(
		ctx, tx, qtx, batch.OwnerID, lockedSubs, savedTargets, false, ts, &retiredFigs, &retiredCorrs,
	); err != nil {
		return nil, nil, nil, nil, err
	}
	return regradedIDs, oldExports, retiredFigs, retiredCorrs, nil
}
