package grading

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type calibrateQuestionReq struct {
	QuestionNo               string   `json:"questionNo"`
	PaperQuestionID          *string  `json:"paperQuestionId"`
	ExampleResultIDs         []string `json:"exampleResultIds"`
	Instructions             *string  `json:"instructions"`
	IncludeAlreadyOverridden bool     `json:"includeAlreadyOverridden"`
}

func (s *Service) handleCalibrateQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req calibrateQuestionReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	req.QuestionNo = strings.TrimSpace(req.QuestionNo)
	if req.QuestionNo == "" || len([]rune(req.QuestionNo)) > 64 || !noNul(req.QuestionNo) {
		return errBadRequest("数据校验失败")
	}
	targetSlotID := ""
	if req.PaperQuestionID != nil && strings.TrimSpace(*req.PaperQuestionID) != "" {
		validSlot, vErr := validateID(strings.TrimSpace(*req.PaperQuestionID))
		if vErr != nil {
			return vErr
		}
		targetSlotID = validSlot
	}
	if req.Instructions != nil && (!noNul(*req.Instructions) || len([]rune(*req.Instructions)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	if req.ExampleResultIDs != nil {
		if len(req.ExampleResultIDs) < 1 || len(req.ExampleResultIDs) > 3 {
			return errBadRequest("数据校验失败")
		}
		seen := make(map[string]bool)
		for _, eid := range req.ExampleResultIDs {
			if !validIDRe.MatchString(eid) || seen[eid] {
				return errBadRequest("校准判例 ID 不可重复")
			}
			seen[eid] = true
		}
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	targetNormNo := normalizeQuestionNo(req.QuestionNo)

	type calOutcome struct {
		queued            int
		exampleCount      int
		skippedOverridden int
		skippedRegrading  int
		targetIDs         []string
		exampleIDs        []string
		oldExportKeys     []string
		retiredFigs       []string
		retiredCorrs      []string
	}
	aiLimitTaken := false
	res, err := withTransientRetry(r.Context(), func() (calOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return calOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions(asc) -> question_results(asc)
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return calOutcome{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return calOutcome{}, err
		}
		isOnline, err := isBatchOnlineTx(r.Context(), tx, live.ID)
		if err != nil {
			return calOutcome{}, err
		}
		if live.Published && !isOnline {
			return calOutcome{}, errConflict("当前批次已发布成绩，请先撤回成绩发布后再发起同题尺度校准")
		}
		var isReturned func(sqlcgen.Submission) bool
		if isOnline {
			isReturned = buildReturnedStudentCheckerTx(r.Context(), qtx, live)
		}
		lockedSubs, err := qtx.LockSubmissionsByBatchID(r.Context(), live.ID)
		if err != nil {
			return calOutcome{}, err
		}
		subByID := make(map[string]sqlcgen.Submission)
		var allNormMatches []sqlcgen.QuestionResult
		for _, ls := range lockedSubs {
			if ls.Status != "done" {
				continue
			}
			subByID[ls.ID] = ls
			qrs, err := qtx.ListQuestionResultsBySubmissionID(r.Context(), ls.ID)
			if err != nil {
				return calOutcome{}, err
			}
			for _, qr := range qrs {
				if normalizeQuestionNo(qr.QuestionNo) == targetNormNo {
					allNormMatches = append(allNormMatches, qr)
				}
			}
		}
		var matchingPaperSlots []sqlcgen.ListPaperQuestionsByPaperIDRow
		validSlotOnPaper := make(map[string]bool)
		if live.PaperID != nil && *live.PaperID != "" {
			pqs, pErr := qtx.ListPaperQuestionsByPaperID(r.Context(), *live.PaperID)
			if pErr != nil {
				return calOutcome{}, pErr
			}
			for _, pq := range pqs {
				validSlotOnPaper[pq.ID] = true
				if normalizeQuestionNo(pq.No) == targetNormNo {
					matchingPaperSlots = append(matchingPaperSlots, pq)
				}
			}
		}
		if targetSlotID != "" && len(validSlotOnPaper) > 0 && !validSlotOnPaper[targetSlotID] {
			return calOutcome{}, errBadRequest("指定的试卷题目槽位不存在或不属于当前批次试卷")
		}
		effSlotID := targetSlotID
		if effSlotID == "" && len(req.ExampleResultIDs) > 0 {
			exLookup := make(map[string]bool, len(req.ExampleResultIDs))
			for _, eid := range req.ExampleResultIDs {
				exLookup[eid] = true
			}
			inferredSlot := ""
			mixedSlots := false
			for _, qr := range allNormMatches {
				if exLookup[qr.ID] {
					sid := derefStr(qr.PaperItemID)
					if sid == "" {
						sid = derefStr(qr.PaperQuestionID)
					}
					if sid != "" {
						if inferredSlot == "" {
							inferredSlot = sid
						} else if inferredSlot != sid {
							mixedSlots = true
						}
					}
				}
			}
			if !mixedSlots {
				effSlotID = inferredSlot
			}
		}
		if effSlotID == "" && len(matchingPaperSlots) > 1 {
			return calOutcome{}, errBadRequest("当前试卷存在多个同题号模块题目，请指定目标模块题目槽位 paperQuestionId")
		}
		var candIDs []string
		for _, qr := range allNormMatches {
			rowSlot := derefStr(qr.PaperItemID)
			if rowSlot == "" {
				rowSlot = derefStr(qr.PaperQuestionID)
			}
			if effSlotID != "" && ((rowSlot != "" && rowSlot != effSlotID) || (len(matchingPaperSlots) > 1 && rowSlot == "")) {
				continue
			}
			candIDs = append(candIDs, qr.ID)
		}
		sort.Strings(candIDs)
		var matching []sqlcgen.QuestionResult
		if len(candIDs) > 0 {
			matching, err = qtx.LockQuestionResultsByIDs(r.Context(), candIDs)
			if err != nil {
				return calOutcome{}, err
			}
		}
		eligibleByID := make(map[string]sqlcgen.QuestionResult)
		var eligible []sqlcgen.QuestionResult
		for _, row := range matching {
			if row.TeacherOverridden && row.Status == "ok" && row.Score != nil {
				eligibleByID[row.ID] = row
				eligible = append(eligible, row)
			}
		}
		var chosen []sqlcgen.QuestionResult
		if len(req.ExampleResultIDs) > 0 {
			for _, eid := range req.ExampleResultIDs {
				hit, ok := eligibleByID[eid]
				if !ok {
					return calOutcome{}, errBadRequest("所选校准判例必须属于本批次同题且已由教师人工确认")
				}
				chosen = append(chosen, hit)
			}
		} else {
			sort.Slice(eligible, func(i, j int) bool {
				if !eligible[i].UpdatedAt.Equal(eligible[j].UpdatedAt) {
					return eligible[i].UpdatedAt.After(eligible[j].UpdatedAt)
				}
				return eligible[i].ID < eligible[j].ID
			})
			if len(eligible) > 3 {
				chosen = eligible[:3]
			} else {
				chosen = eligible
			}
		}
		if len(chosen) == 0 {
			return calOutcome{}, errBadRequest("请先手动复核或改判至少 1 份本题答卷，再发起同题尺度校准")
		}
		exSet := make(map[string]bool, len(chosen))
		exIDs := make([]string, 0, len(chosen))
		examples := make([]CalibrationExample, 0, len(chosen))
		for _, row := range chosen {
			exSet[row.ID] = true
			exIDs = append(exIDs, row.ID)
			steps := parseStringSlice(row.StudentSteps)
			if len(steps) > 20 {
				steps = steps[:20]
			}
			for i := range steps {
				steps[i] = safeTruncateCodePoints(steps[i], 1000)
			}
			stepScores := parseStepScores(row.StepScores)
			if row.StepScoresOverridden {
				stepScores = []StepScoreItem{}
			}
			examples = append(examples, CalibrationExample{
				SourceResultID:       row.ID,
				StudentLabel:         safeTruncateCodePoints(subByID[row.SubmissionID].Label, 200),
				Score:                *row.Score,
				MaxScore:             row.MaxScore,
				Verdict:              row.Verdict,
				StudentAnswerLatex:   safeTruncateCodePoints(row.StudentAnswerLatex, 4000),
				StudentSteps:         steps,
				StepScores:           stepScores,
				StepScoresOverridden: row.StepScoresOverridden,
				ErrorTag:             row.ErrorTag,
				Comment:              safeTruncateCodePoints(row.Comment, 2000),
			})
		}
		skippedOver, skippedRegr, skippedReturned := 0, 0, 0
		var targets []sqlcgen.QuestionResult
		for _, row := range matching {
			if exSet[row.ID] {
				continue
			}
			if row.Status == "regrading" {
				skippedRegr++
				continue
			}
			if !req.IncludeAlreadyOverridden && row.TeacherOverridden {
				skippedOver++
				continue
			}
			if isOnline && isReturned != nil && isReturned(subByID[row.SubmissionID]) {
				skippedReturned++
				continue
			}
			targets = append(targets, row)
		}
		if len(targets) > 200 {
			return calOutcome{}, errBadRequest("单次尺度校准最多支持 200 份答卷，请分批处理")
		}
		if len(targets) == 0 {
			if isOnline && skippedReturned > 0 {
				return calOutcome{}, errConflict("当前题目所有可校准答卷均已发还学生，无法发起同题尺度校准")
			}
			return calOutcome{
				queued: 0, exampleCount: len(chosen), skippedOverridden: skippedOver,
				skippedRegrading: skippedRegr, targetIDs: []string{}, exampleIDs: exIDs,
			}, tx.Commit(r.Context())
		}
		allCheck := append(append([]sqlcgen.QuestionResult(nil), chosen...), targets...)
		okRegrade, err := canRegradeTx(r.Context(), qtx, live.PaperID, allCheck)
		if err != nil {
			return calOutcome{}, err
		}
		if !okRegrade {
			return calOutcome{}, errConflict(inconsistentStandardMsg)
		}
		if !aiLimitTaken {
			if err := s.bridge.TakeAILimit(actor.ID); err != nil {
				return calOutcome{}, err
			}
			aiLimitTaken = true
		}

		extraInst := ""
		if req.Instructions != nil {
			extraInst = strings.TrimSpace(*req.Instructions)
		}
		targetIDs := make([]string, 0, len(targets))
		savedTargets := make([]sqlcgen.QuestionResult, 0, len(targets))
		nowStamp := s.now()
		for _, tgt := range targets {
			reqID := uuid.NewString()
			opts := RegradeOptions{RequestID: reqID, CalibrationExamples: examples}
			if extraInst != "" {
				opts.Instructions = &extraInst
			}
			next := tgt
			next.Status = "regrading"
			next.RegradeOptions = mustJSON(opts)
			next.UpdatedAt = nextUpdatedAt(nowStamp, tgt.UpdatedAt)
			savedRow, err := upsertQuestionResultTx(r.Context(), qtx, next)
			if err != nil {
				return calOutcome{}, err
			}
			if err := s.enqueueRegradeQuestionTx(r.Context(), tx, RegradeQuestionArgs{
				ResultID:     savedRow.ID,
				BatchID:      live.ID,
				SubmissionID: savedRow.SubmissionID,
				RequestID:    reqID,
				Instructions: extraInst,
			}); err != nil {
				return calOutcome{}, err
			}
			if err := publishResultEventTx(r.Context(), tx, live.ID, savedRow); err != nil {
				return calOutcome{}, err
			}
			targetIDs = append(targetIDs, savedRow.ID)
			savedTargets = append(savedTargets, savedRow)
		}
		affectedSubIDs := make(map[string]bool, len(savedTargets))
		for _, savedRow := range savedTargets {
			affectedSubIDs[savedRow.SubmissionID] = true
		}
		subIDList := make([]string, 0, len(affectedSubIDs))
		for sid := range affectedSubIDs {
			subIDList = append(subIDList, sid)
		}
		sort.Strings(subIDList)
		var oldExportKeys []string
		for _, sid := range subIDList {
			sub := subByID[sid]
			_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, nextUpdatedAt(nowStamp, sub.UpdatedAt))
			if err != nil {
				return calOutcome{}, err
			}
			if oldExp != nil && *oldExp != "" {
				oldExportKeys = append(oldExportKeys, *oldExp)
			}
			if oldExpDet != nil && *oldExpDet != "" {
				oldExportKeys = append(oldExportKeys, *oldExpDet)
			}
		}
		var retiredFigs, retiredCorrs []string
		if err := revokeTeacherAndStudentMistakesForSubResultsTx(
			r.Context(), tx, qtx, live.OwnerID, lockedSubs, savedTargets,
			false, nowStamp, &retiredFigs, &retiredCorrs,
		); err != nil {
			return calOutcome{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return calOutcome{}, err
		}
		return calOutcome{
			queued: len(targetIDs), exampleCount: len(chosen),
			skippedOverridden: skippedOver, skippedRegrading: skippedRegr,
			targetIDs: targetIDs, exampleIDs: exIDs, oldExportKeys: oldExportKeys,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs,
		}, nil
	})
	if err != nil {
		return err
	}
	if len(res.targetIDs) > 0 {
		var rel releasedUndoAssets
		for _, tid := range res.targetIDs {
			mergeReleased(&rel, s.undo.InvalidateResult(tid))
		}
		bg := context.Background()
		if len(res.oldExportKeys) > 0 {
			s.deleteUnreferenced(bg, res.oldExportKeys)
		}
		s.cleanupRetiredAssets(
			bg,
			append(res.retiredFigs, rel.Figures...),
			append(res.retiredCorrs, rel.Corrections...),
			rel.Slices,
			[]string{b.OwnerID},
		)
	}
	status := http.StatusAccepted
	if res.queued == 0 {
		status = http.StatusOK
	}
	s.bridge.WriteJSON(w, status, map[string]any{
		"queued":            res.queued,
		"exampleCount":      res.exampleCount,
		"skippedOverridden": res.skippedOverridden,
		"skippedRegrading":  res.skippedRegrading,
		"targetResultIds":   res.targetIDs,
		"exampleResultIds":  res.exampleIDs,
	})
	return nil
}
