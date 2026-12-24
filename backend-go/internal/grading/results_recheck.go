package grading

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func (s *Service) handleResolveRecheck(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req resolveRecheckReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	choice, ok := normalizeRecheckChoice(req.Choice)
	if !ok {
		return errBadRequest("数据校验失败")
	}
	var hasErrorTag bool
	var errorTagVal *string
	if len(req.ErrorTag) > 0 {
		hasErrorTag = true
		t := strings.TrimSpace(string(req.ErrorTag))
		if t != "null" {
			var sv string
			if uErr := json.Unmarshal(req.ErrorTag, &sv); uErr != nil || !allowedErrorTags[sv] {
				return errBadRequest("数据校验失败")
			}
			errorTagVal = &sv
		}
	}
	if req.Comment != nil && (!noNul(*req.Comment) || len([]rune(*req.Comment)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	if choice == "custom" {
		if req.Score == nil || !isValidScore(*req.Score) {
			return errBadRequest("请先给出有效得分与明确判定后再确认")
		}
		if req.Verdict != nil && (!allowedVerdicts[*req.Verdict] || *req.Verdict == "review") {
			return errBadRequest("数据校验失败")
		}
	}

	origQR, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	_, b, err := s.readSub(r.Context(), actor, origQR.SubmissionID)
	if err != nil {
		return err
	}

	type rcOut struct {
		row             sqlcgen.QuestionResult
		oldExp          *string
		oldExpDet       *string
		studentOwnerID  *string
		prevResult      sqlcgen.QuestionResult
		prevAudit       recheckAuditState
		prevMistake     *MistakeRow
		prevStuMistake  *MistakeRow
		afterMistake    *MistakeRow
		afterStuMistake *MistakeRow
		retiredFigs     []string
		retiredCorrs    []string
		retiredSlice    *string
	}
	out, err := withTransientRetry(r.Context(), func() (rcOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return rcOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions -> question_results -> users -> mistakes
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return rcOut{}, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return rcOut{}, err
		}
		sub, err := qtx.LockSubmissionByID(r.Context(), origQR.SubmissionID)
		if err != nil {
			return rcOut{}, errNotFound("记录不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), origQR.ID)
		if err != nil {
			return rcOut{}, errNotFound("记录不存在")
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return rcOut{}, errConflict("本题正在处理中")
		}
		if req.ExpectedUpdatedAt != nil && !updatedAtEqual(*req.ExpectedUpdatedAt, live.UpdatedAt) {
			return rcOut{}, errConflict("该题刚刚已被修改，请刷新核对后再处理复核分歧")
		}
		if isNullJSON(live.Recheck) {
			return rcOut{}, errConflict("该题当前没有待处理的挑刺复核分歧")
		}
		var rc QuestionRecheck
		if err := json.Unmarshal(live.Recheck, &rc); err != nil || rc.Status != "pending" {
			return rcOut{}, errConflict("该题当前没有待处理的挑刺复核分歧")
		}
		if rc.StepScores == nil {
			rc.StepScores = []StepScoreItem{}
		}
		if rc.Issues == nil {
			rc.Issues = []string{}
		}

		isReturnedStu, prevM, prevStuM, err := lockResultEditUsersAndMistakesTx(r.Context(), qtx, liveBatch, sub, live)
		if err != nil {
			return rcOut{}, err
		}
		prevAudit, err := loadRecheckAuditTx(r.Context(), tx, live.ID)
		if err != nil {
			return rcOut{}, err
		}
		rc.PartResults = parsePartResults(prevAudit.PartResults)
		prevResult := live

		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		tsStr := formatTime(ts)
		slotID := live.PaperQuestionID
		if slotID == nil {
			slotID = live.PaperItemID
		}
		var rawSlot *sourceQuestionInfo
		if slotID != nil {
			if pq, pErr := qtx.GetPaperQuestionByID(r.Context(), *slotID); pErr == nil {
				rawSlot = fromPaperQuestionRow(pq)
			}
		}
		slot := matchingSlotInfo(live.QuestionID, rawSlot)
		liveParts := parsePartResults(live.PartResults)
		var stdParts []grader.StandardPartItem
		if slot != nil {
			stdParts = parseStandardParts(slot.Parts)
		}

		nextRow := live
		nextRow.UpdatedAt = ts
		switch choice {
		case "primary":
			if live.Score == nil || live.Verdict == "review" {
				return rcOut{}, errBadRequest("主审尚未给出有效得分与明确判定，无法直接采纳主审，请手动输入得分或采纳复核")
			}
			if inv := grader.ValidateScoreVerdictInvariant(live.Verdict, live.Score, live.MaxScore); inv != nil {
				return rcOut{}, errConflict("主审判定与分值矛盾，无法直接采纳：" + inv.Message)
			}
			if _, pErr := validateCompositePartAdoption(live.Verdict, live.Score, live.MaxScore, liveParts, liveParts, stdParts); pErr != nil {
				return rcOut{}, pErr
			}
			rc.Status = "adopted_primary"
			rc.ResolvedAt = &tsStr
			nextRow.Status = "ok"
			nextRow.TeacherOverridden = true
			nextRow.Recheck = mustJSON(rc)
		case "custom":
			if *req.Score > live.MaxScore {
				return rcOut{}, errBadRequest("得分不得大于满分")
			}
			sc := *req.Score
			v := "partial"
			if req.Verdict != nil {
				v = *req.Verdict
			} else if sc == live.MaxScore {
				v = "correct"
			} else if sc == 0 {
				v = "wrong"
			}
			if inv := grader.ValidateScoreVerdictInvariant(v, &sc, live.MaxScore); inv != nil {
				return rcOut{}, errBadRequest("判定与分值矛盾：" + inv.Message)
			}
			candParts := liveParts
			if req.PartResults != nil {
				candParts = *req.PartResults
			}
			normParts, pErr := validateCompositePartAdoption(v, &sc, live.MaxScore, candParts, liveParts, stdParts)
			if pErr != nil {
				return rcOut{}, pErr
			}
			if len(normParts) > 0 {
				nextRow.PartResults = mustJSON(normParts)
			}
			rc.Status = "adopted_primary"
			rc.ResolvedAt = &tsStr
			nextRow.Score = &sc
			nextRow.Verdict = v
			nextRow.Status = "ok"
			nextRow.TeacherOverridden = true
			if len(parseStepScores(live.StepScores)) > 0 {
				nextRow.StepScoresOverridden = true
			}
			if req.Comment != nil {
				nextRow.Comment = *req.Comment
			}
			if v == "correct" {
				nextRow.ErrorTag = nil
				nextRow.WrongExcerptLatex = nil
			} else if hasErrorTag {
				nextRow.ErrorTag = errorTagVal
			}
			nextRow.Recheck = mustJSON(rc)
		case "recheck":
			if math.Round(rc.MaxScore*100) != math.Round(live.MaxScore*100) {
				return rcOut{}, errConflict("本题满分已变更，旧复核建议已失效，请重新批改或手动核对")
			}
			if inv := grader.ValidateScoreVerdictInvariant(rc.Verdict, rc.Score, live.MaxScore); inv != nil {
				return rcOut{}, errConflict("复核结果判定与分值矛盾，请直接手动核对打分")
			}
			if rc.Score != nil {
				sc := *rc.Score
				normParts, pErr := validateCompositePartAdoption(rc.Verdict, rc.Score, live.MaxScore, rc.PartResults, liveParts, stdParts)
				if pErr != nil {
					return rcOut{}, pErr
				}
				if len(normParts) > 0 {
					nextRow.PartResults = mustJSON(normParts)
				}
				adoptSteps := isRecheckRubricCompatibleTx(r.Context(), qtx, liveBatch, live, slot, rc)
				rc.Status = "adopted_recheck"
				rc.ResolvedAt = &tsStr
				nextRow.Score = &sc
				nextRow.Verdict = rc.Verdict
				nextRow.Status = "ok"
				nextRow.TeacherOverridden = true
				if adoptSteps {
					nextRow.StepScores = mustJSON(rc.StepScores)
					nextRow.StepScoresOverridden = false
				} else {
					nextRow.StepScoresOverridden = len(parseStepScores(live.StepScores)) > 0 || len(rc.StepScores) > 0
				}
				if rc.Verdict == "correct" {
					nextRow.ErrorTag = nil
					nextRow.WrongExcerptLatex = nil
				} else {
					nextRow.ErrorTag = rc.ErrorTag
				}
				if strings.TrimSpace(rc.Comment) != "" {
					nextRow.Comment = rc.Comment
				}
				nextRow.Recheck = mustJSON(rc)
			} else {
				rc.Status = "adopted_recheck"
				rc.ResolvedAt = &tsStr
				nextRow.Score = nil
				nextRow.Verdict = "review"
				nextRow.Status = "needs_review"
				nextRow.TeacherOverridden = false
				nextRow.StepScoresOverridden = len(parseStepScores(live.StepScores)) > 0
				nextRow.ErrorTag = rc.ErrorTag
				if strings.TrimSpace(rc.Comment) != "" {
					nextRow.Comment = rc.Comment
				}
				nextRow.Recheck = mustJSON(rc)
			}
		}

		hasTeacherReg := false
		for _, reg := range parseAnswerRegions(live.AnswerRegions) {
			if reg.Source == "teacher" {
				hasTeacherReg = true
				break
			}
		}
		if !shouldPersistAnswerSlice(nextRow.Verdict, nextRow.Status, extractResultPositionWarning(live) != "", hasTeacherReg) {
			nextRow.AnswerSliceKey = nil
		}
		var retiredSlice *string
		if live.AnswerSliceKey != nil && derefStr(nextRow.AnswerSliceKey) != *live.AnswerSliceKey {
			retiredSlice = live.AnswerSliceKey
		}

		savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
		if err != nil {
			return rcOut{}, err
		}
		resolvedStatus := rc.Status
		if err := updateRecheckAuditTx(r.Context(), tx, savedRow.ID, recheckAuditState{Status: &resolvedStatus}); err != nil {
			return rcOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
			OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: slot,
			Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
		}); err != nil {
			return rcOut{}, err
		}
		if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedRow, slot, ts, &retiredFigs, &retiredCorrs); err != nil {
			return rcOut{}, err
		}
		afterM, err := findMistakeForResultTx(r.Context(), qtx, liveBatch.OwnerID, savedRow)
		if err != nil {
			return rcOut{}, err
		}
		var afterStuM *MistakeRow
		var stuOwnerID *string
		if isReturnedStu && sub.StudentID != nil {
			sid := *sub.StudentID
			stuOwnerID = &sid
			afterStuM, err = findMistakeForResultTx(r.Context(), qtx, sid, savedRow)
			if err != nil {
				return rcOut{}, err
			}
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return rcOut{}, err
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, savedRow); err != nil {
			return rcOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return rcOut{}, err
		}
		return rcOut{
			row: savedRow, oldExp: oldExp, oldExpDet: oldExpDet,
			studentOwnerID: stuOwnerID, prevResult: prevResult, prevAudit: prevAudit, prevMistake: prevM, prevStuMistake: prevStuM,
			afterMistake: afterM, afterStuMistake: afterStuM,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs, retiredSlice: retiredSlice,
		}, nil
	})
	if err != nil {
		return err
	}

	undoToken := uuid.NewString()
	var expMID, expMDigest, expStuMID, expStuMDigest *string
	if out.afterMistake != nil {
		id := out.afterMistake.ID
		d := mistakeVersionDigest(out.afterMistake)
		expMID, expMDigest = &id, &d
	}
	if out.afterStuMistake != nil {
		id := out.afterStuMistake.ID
		d := mistakeVersionDigest(out.afterStuMistake)
		expStuMID, expStuMDigest = &id, &d
	}
	relUndo := s.undo.Save(UndoSnapshot{
		Token:                        undoToken,
		OwnerID:                      actor.ID,
		BatchID:                      b.ID,
		ResultID:                     out.row.ID,
		StudentOwnerID:               out.studentOwnerID,
		ExpectedResultDigest:         resultVersionDigest(out.row),
		ExpectedMistakeID:            expMID,
		ExpectedMistakeDigest:        expMDigest,
		ExpectedStudentMistakeID:     expStuMID,
		ExpectedStudentMistakeDigest: expStuMDigest,
		PreviousResult:               out.prevResult,
		PreviousRecheckAudit:         &out.prevAudit,
		PreviousMistake:              out.prevMistake,
		PreviousStudentMistake:       out.prevStuMistake,
		ExpiresAt:                    s.now().Add(undoTTL),
	})
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	slices := append([]releasedSliceEntry(nil), relUndo.Slices...)
	if out.retiredSlice != nil {
		slices = append(slices, releasedSliceEntry{Key: *out.retiredSlice, ResultID: out.row.ID})
	}
	owners := []string{b.OwnerID}
	if out.prevStuMistake != nil {
		owners = append(owners, out.prevStuMistake.OwnerID)
	}
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), append(out.retiredCorrs, relUndo.Corrections...), slices, owners)
	w.Header().Set("X-Undo-Token", undoToken)
	view := toQuestionResultView(out.row)
	enrichQuestionResultView(r.Context(), s.pool, &view)
	s.bridge.WriteJSON(w, http.StatusOK, view)
	return nil
}
