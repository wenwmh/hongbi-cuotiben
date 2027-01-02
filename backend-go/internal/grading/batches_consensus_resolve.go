package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

type resolveConsensusGroupReq struct {
	ResultIDs []string `json:"resultIds"`
	Verdict   string   `json:"verdict"`
	Score     *float64 `json:"score"`
	Comment   *string  `json:"comment"`
	ErrorTag  *string  `json:"errorTag"`
}

type resolveConsensusGroupResp struct {
	Resolved            int                  `json:"resolved"`
	AffectedSubmissions int                  `json:"affectedSubmissions"`
	Results             []QuestionResultView `json:"results"`
}

func (s *Service) handleResolveConsensusGroup(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req resolveConsensusGroupReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if len(req.ResultIDs) == 0 || len(req.ResultIDs) > 500 {
		return errBadRequest("单次批量裁决须提供 1–500 条题目结果")
	}
	seenIDs := make(map[string]bool, len(req.ResultIDs))
	sortedIDs := make([]string, 0, len(req.ResultIDs))
	for _, rawID := range req.ResultIDs {
		id, vErr := validateID(rawID)
		if vErr != nil {
			return vErr
		}
		if !seenIDs[id] {
			seenIDs[id] = true
			sortedIDs = append(sortedIDs, id)
		}
	}
	sort.Strings(sortedIDs)

	req.Verdict = strings.TrimSpace(req.Verdict)
	if !allowedVerdicts[req.Verdict] || req.Verdict == "review" {
		return errBadRequest("批量裁决必须给出明确判定（correct/wrong/partial/blank）")
	}
	if req.Score == nil || !isValidScore(*req.Score) {
		return errBadRequest("请提供有效的非负得分")
	}
	if req.Comment != nil && (!noNul(*req.Comment) || len([]rune(*req.Comment)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	var errTagVal *string
	hasErrTag := false
	if req.ErrorTag != nil {
		hasErrTag = true
		tr := strings.TrimSpace(*req.ErrorTag)
		if tr != "" {
			if !allowedErrorTags[tr] {
				return errBadRequest("数据校验失败")
			}
			errTagVal = &tr
		}
	}

	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}

	type consensusOut struct {
		savedRows     []sqlcgen.QuestionResult
		affectedSubs  int
		oldExports    []*string
		retiredFigs   []string
		retiredCorrs  []string
		retiredSlices []releasedSliceEntry
	}
	out, err := withTransientRetry(r.Context(), func() (consensusOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return consensusOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Strict global lock order:
		// batches -> submissions(COLLATE "C" ASC) -> question_results(COLLATE "C" ASC) -> users(COLLATE "C" ASC) -> mistakes(COLLATE "C" ASC)
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return consensusOut{}, errNotFound("记录不存在")
			}
			return consensusOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return consensusOut{}, err
		}
		if err := checkBatchNotPublishedOrReturnedTx(
			r.Context(), tx, liveBatch,
			"当前批次已发布成绩，请先撤回成绩发布后再执行同答案群体批量裁决",
			"当前批次已有发还给学生的答卷，无法执行同答案群体批量裁决",
		); err != nil {
			return consensusOut{}, err
		}

		lockedSubs, err := qtx.LockSubmissionsByBatchID(r.Context(), liveBatch.ID)
		if err != nil {
			return consensusOut{}, err
		}
		subByID := make(map[string]sqlcgen.Submission, len(lockedSubs))
		for _, ls := range lockedSubs {
			subByID[ls.ID] = ls
		}

		lockedResults, err := qtx.LockQuestionResultsByIDs(r.Context(), sortedIDs)
		if err != nil {
			return consensusOut{}, err
		}
		if len(lockedResults) != len(sortedIDs) {
			return consensusOut{}, errNotFound("部分题目结果不存在")
		}

		sc := *req.Score
		affectedSubSet := make(map[string]bool)
		var affectedSubList []sqlcgen.Submission
		for _, qr := range lockedResults {
			sub, inBatch := subByID[qr.SubmissionID]
			if !inBatch {
				return consensusOut{}, errBadRequest("所选题目结果必须全部属于当前批次")
			}
			if sub.Status != "done" || qr.Status == "regrading" {
				return consensusOut{}, errConflict("部分答卷仍在批改或重批中，请等待完成后再批量裁决")
			}
			if qno.IsPlaceholderQuestionNo(qr.QuestionNo) {
				return consensusOut{}, errConflict("存在题号未识别的记录，请先修正题号后再批量定案")
			}
			if sc > qr.MaxScore {
				return consensusOut{}, errBadRequest("得分不得大于本题满分")
			}
			if inv := grader.ValidateScoreVerdictInvariant(req.Verdict, &sc, qr.MaxScore); inv != nil {
				return consensusOut{}, errBadRequest("判定与分值矛盾：" + inv.Message)
			}
			if !affectedSubSet[sub.ID] {
				affectedSubSet[sub.ID] = true
				affectedSubList = append(affectedSubList, sub)
			}
		}

		if err := prelockMultiSubMistakesTx(r.Context(), tx, qtx, liveBatch.OwnerID, affectedSubList, lockedResults); err != nil {
			return consensusOut{}, err
		}

		slotByID, _ := loadPaperSlotMapTx(r.Context(), qtx, liveBatch.PaperID)
		nowStamp := s.now()
		var savedRows []sqlcgen.QuestionResult
		var retiredFigs, retiredCorrs []string
		var retiredSlices []releasedSliceEntry

		for _, live := range lockedResults {
			sub := subByID[live.SubmissionID]
			slotID := live.PaperQuestionID
			if slotID == nil {
				slotID = live.PaperItemID
			}
			var rawSlot *sourceQuestionInfo
			if slotID != nil && *slotID != "" {
				rawSlot = slotByID[*slotID]
				if rawSlot == nil {
					if pq, pErr := qtx.GetPaperQuestionByID(r.Context(), *slotID); pErr == nil {
						rawSlot = fromPaperQuestionRow(pq)
					}
				}
			}
			slot := matchingSlotInfo(live.QuestionID, rawSlot)
			var stdParts []grader.StandardPartItem
			if slot != nil {
				stdParts = parseStandardParts(slot.Parts)
			}
			liveParts := parsePartResults(live.PartResults)
			nextPartsRaw := live.PartResults
			if len(liveParts) > 0 || len(stdParts) > 0 {
				synthParts, pErr := synthesizeConsensusCompositeParts(req.Verdict, sc, live.MaxScore, liveParts, stdParts)
				if pErr != nil {
					return consensusOut{}, pErr
				}
				nextPartsRaw = mustJSON(synthParts)
			}

			prevAudit, err := loadRecheckAuditTx(r.Context(), tx, live.ID)
			if err != nil {
				return consensusOut{}, err
			}

			ts := nextUpdatedAt(nowStamp, live.UpdatedAt)
			tsStr := formatTime(ts)
			nextRow := live
			nextRow.Status = "ok"
			nextRow.TeacherOverridden = true
			nextRow.Verdict = req.Verdict
			scoreCopy := sc
			nextRow.Score = &scoreCopy
			nextRow.PartResults = nextPartsRaw
			if len(parseStepScores(live.StepScores)) > 0 {
				nextRow.StepScoresOverridden = true
			}
			if req.Comment != nil {
				nextRow.Comment = *req.Comment
			} else {
				nextRow.Comment = grader.CleanReviewRequestTail(live.Comment)
			}
			if req.Verdict == "correct" {
				nextRow.ErrorTag = nil
				nextRow.WrongExcerptLatex = nil
			} else if hasErrTag {
				nextRow.ErrorTag = errTagVal
			}
			if !isNullJSON(live.Recheck) {
				var rc QuestionRecheck
				if json.Unmarshal(live.Recheck, &rc) == nil {
					if rc.Status == "pending" {
						rc.Status = "adopted_primary"
						rc.ResolvedAt = &tsStr
						nextRow.Recheck = mustJSON(rc)
					} else if live.Score == nil || *live.Score != sc || live.Verdict != req.Verdict {
						nextRow.Recheck = nil
					}
				}
			}

			hasTeacherReg := false
			for _, reg := range parseAnswerRegions(live.AnswerRegions) {
				if reg.Source == "teacher" {
					hasTeacherReg = true
					break
				}
			}
			preserveSlice := hasTeacherReg && live.Verdict == "correct" && live.Status == "ok" && req.Verdict == "correct"
			if !shouldPersistAnswerSlice(req.Verdict, "ok", extractResultPositionWarning(live) != "", preserveSlice) {
				nextRow.AnswerSliceKey = nil
			}
			if live.AnswerSliceKey != nil && derefStr(nextRow.AnswerSliceKey) != *live.AnswerSliceKey {
				retiredSlices = append(retiredSlices, releasedSliceEntry{Key: *live.AnswerSliceKey, ResultID: live.ID})
			}
			nextRow.UpdatedAt = ts

			savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
			if err != nil {
				return consensusOut{}, err
			}
			audit := prevAudit.withDecision(live.Recheck, "consensus_batch")
			if err := updateRecheckAuditTx(r.Context(), tx, savedRow.ID, audit); err != nil {
				return consensusOut{}, err
			}
			if err := recordDecision(r.Context(), tx, savedRow, actor.ID, "consensus_batch", nil); err != nil {
				return consensusOut{}, err
			}
			if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
				OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: slot,
				Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
			}); err != nil {
				return consensusOut{}, err
			}
			if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedRow, slot, ts, &retiredFigs, &retiredCorrs); err != nil {
				return consensusOut{}, err
			}
			if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, savedRow); err != nil {
				return consensusOut{}, err
			}
			savedRows = append(savedRows, savedRow)
		}

		sort.Slice(affectedSubList, func(i, j int) bool { return affectedSubList[i].ID < affectedSubList[j].ID })
		var oldExports []*string
		for _, sub := range affectedSubList {
			recompSub, oldExp, oldExpDet, rErr := recomputeSubmissionTx(r.Context(), qtx, sub, nextUpdatedAt(nowStamp, sub.UpdatedAt))
			if rErr != nil {
				return consensusOut{}, rErr
			}
			oldExports = append(oldExports, oldExp, oldExpDet)
			if err := publishSubmissionEventTx(r.Context(), tx, recompSub); err != nil {
				return consensusOut{}, err
			}
		}

		if err := tx.Commit(r.Context()); err != nil {
			return consensusOut{}, err
		}
		return consensusOut{
			savedRows: savedRows, affectedSubs: len(affectedSubList),
			oldExports: oldExports, retiredFigs: retiredFigs,
			retiredCorrs: retiredCorrs, retiredSlices: retiredSlices,
		}, nil
	})
	if err != nil {
		return err
	}

	s.InvalidateUndoResults(sortedIDs)
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExports...)
	s.cleanupRetiredAssets(bg, out.retiredFigs, out.retiredCorrs, out.retiredSlices, []string{b.OwnerID})

	byID := make(map[string]QuestionResultView, len(out.savedRows))
	for _, row := range out.savedRows {
		v := toQuestionResultView(row)
		enrichQuestionResultView(r.Context(), s.pool, &v)
		byID[row.ID] = v
	}
	views := make([]QuestionResultView, 0, len(req.ResultIDs))
	emitted := make(map[string]bool, len(req.ResultIDs))
	for _, rawID := range req.ResultIDs {
		id := strings.TrimSpace(rawID)
		if !emitted[id] {
			emitted[id] = true
			if v, ok := byID[id]; ok {
				views = append(views, v)
			}
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, resolveConsensusGroupResp{
		Resolved:            len(views),
		AffectedSubmissions: out.affectedSubs,
		Results:             views,
	})
	return nil
}

func synthesizeConsensusCompositeParts(
	verdict string,
	score, maxScore float64,
	liveParts []grader.GradedPartResult,
	stdParts []grader.StandardPartItem,
) ([]grader.GradedPartResult, error) {
	if verdict == "correct" && score == maxScore {
		base := liveParts
		if len(stdParts) > 0 && len(base) != len(stdParts) {
			base = make([]grader.GradedPartResult, len(stdParts))
			for i, sp := range stdParts {
				base[i] = grader.GradedPartResult{PartID: sp.ID, PartNo: sp.PartNo, MaxScore: sp.MaxScore}
			}
		}
		cand := make([]grader.GradedPartResult, len(base))
		for i, p := range base {
			ms := p.MaxScore
			if i < len(stdParts) {
				ms = stdParts[i].MaxScore
			}
			sc := ms
			p.MaxScore = ms
			p.Score = &sc
			p.Verdict = "correct"
			cand[i] = p
		}
		return validateCompositePartAdoption(verdict, &score, maxScore, cand, liveParts, stdParts)
	}
	if score == 0 && (verdict == "wrong" || verdict == "blank") {
		base := liveParts
		if len(stdParts) > 0 && len(base) != len(stdParts) {
			base = make([]grader.GradedPartResult, len(stdParts))
			for i, sp := range stdParts {
				base[i] = grader.GradedPartResult{PartID: sp.ID, PartNo: sp.PartNo, MaxScore: sp.MaxScore}
			}
		}
		cand := make([]grader.GradedPartResult, len(base))
		for i, p := range base {
			ms := p.MaxScore
			if i < len(stdParts) {
				ms = stdParts[i].MaxScore
			}
			zero := 0.0
			p.MaxScore = ms
			p.Score = &zero
			p.Verdict = verdict
			cand[i] = p
		}
		return validateCompositePartAdoption(verdict, &score, maxScore, cand, liveParts, stdParts)
	}
	return validateCompositePartAdoption(verdict, &score, maxScore, liveParts, liveParts, stdParts)
}
