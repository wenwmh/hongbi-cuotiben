package grading

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func (s *Service) handlePatchResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req reviewPatchRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	hasErrorTag, errorTagVal, err := validateResultPatchReq(&req.resultPatchReq)
	if err != nil {
		return err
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

	type patchOut struct {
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
	out, err := withTransientRetry(r.Context(), func() (patchOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return patchOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Strict global lock order: batches -> submissions -> question_results -> users -> mistakes
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return patchOut{}, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return patchOut{}, err
		}
		sub, err := qtx.LockSubmissionByID(r.Context(), origQR.SubmissionID)
		if err != nil {
			return patchOut{}, errNotFound("记录不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), origQR.ID)
		if err != nil {
			return patchOut{}, errNotFound("记录不存在")
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return patchOut{}, errConflict("本题正在处理中")
		}
		if req.ExpectedUpdatedAt != nil && !updatedAtEqual(*req.ExpectedUpdatedAt, live.UpdatedAt) {
			return patchOut{}, errConflict("该题刚刚已在其他页面被修改，请刷新核对后再保存")
		}

		isReturnedStu, prevM, prevStuM, err := lockResultEditUsersAndMistakesTx(r.Context(), qtx, liveBatch, sub, live)
		if err != nil {
			return patchOut{}, err
		}
		prevAudit, err := loadRecheckAuditTx(r.Context(), tx, live.ID)
		if err != nil {
			return patchOut{}, err
		}
		action, err := req.reviewAction(live, prevAudit, int(sub.PageCount))
		if err != nil {
			return patchOut{}, err
		}
		prevResult := live

		var rawSlot *sourceQuestionInfo
		slotID := live.PaperQuestionID
		if slotID == nil {
			slotID = live.PaperItemID
		}
		if slotID != nil {
			if pq, pErr := qtx.GetPaperQuestionByID(r.Context(), *slotID); pErr == nil {
				rawSlot = fromPaperQuestionRow(pq)
			}
		}
		slot := matchingSlotInfo(live.QuestionID, rawSlot)
		if req.PartStepUpdate != nil && slotID != nil && slot == nil {
			return patchOut{}, errConflict("题版已变更，请刷新核对")
		}
		var stdParts []grader.StandardPartItem
		if slot != nil {
			stdParts = parseStandardParts(slot.Parts)
		}

		comp, err := computePatchedGrade(live, &req.resultPatchReq, hasErrorTag, errorTagVal, stdParts)
		if err != nil {
			return patchOut{}, err
		}
		nextQuestionNo := live.QuestionNo
		if req.QuestionNo != nil && *req.QuestionNo != live.QuestionNo {
			if err := validatePatchQuestionNoTx(r.Context(), qtx, liveBatch, sub.ID, live, *req.QuestionNo); err != nil {
				return patchOut{}, err
			}
			nextQuestionNo = *req.QuestionNo
		}
		if qno.IsPlaceholderQuestionNo(nextQuestionNo) && comp.nextStatus == "ok" {
			return patchOut{}, errConflict("题号尚未识别，请先修正为具体题号后再确认核清")
		}
		if comp.nextStatus != "ok" || comp.nextScore == nil || comp.nextVerdict == "review" {
			if err := checkResultWriteAllowedTx(
				r.Context(), tx, qtx, liveBatch, sub.ID,
				"当前批次已发布成绩，如需将题目退回待核请先撤回发布",
				"该答卷已发还给学生，不允许将题目退回待核",
			); err != nil {
				return patchOut{}, err
			}
		}

		nextPage, nextPages, nextAnchorY := int(live.Page), parseIntSlice(live.Pages), live.AnchorY
		if req.Pages != nil {
			var pErr error
			nextPage, nextPages, nextAnchorY, pErr = normalizeResultPages(int(live.Page), *req.Pages, int(sub.PageCount), live.AnchorY)
			if pErr != nil {
				return patchOut{}, pErr
			}
		}
		nextComment := live.Comment
		if req.Comment != nil {
			nextComment = *req.Comment
		}
		nextStuSteps := live.StudentSteps
		if req.StudentSteps != nil {
			nextStuSteps = mustJSON(*req.StudentSteps)
		}

		hasTeacherReg := false
		for _, reg := range parseAnswerRegions(live.AnswerRegions) {
			if reg.Source == "teacher" {
				hasTeacherReg = true
				break
			}
		}
		preserveTeacherSlice := hasTeacherReg && live.Verdict == "correct" && live.Status == "ok" && comp.nextVerdict == "correct" && comp.nextStatus == "ok"
		nextSliceKey := live.AnswerSliceKey
		if !shouldPersistAnswerSlice(comp.nextVerdict, comp.nextStatus, extractResultPositionWarning(live) != "", preserveTeacherSlice) {
			nextSliceKey = nil
		}
		var retiredSlice *string
		if live.AnswerSliceKey != nil && derefStr(nextSliceKey) != *live.AnswerSliceKey {
			retiredSlice = live.AnswerSliceKey
		}

		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		nextRow := live
		nextRow.QuestionNo = nextQuestionNo
		nextRow.Page = int32(nextPage)
		nextRow.Pages = mustJSON(nextPages)
		nextRow.AnchorY = nextAnchorY
		nextRow.AnswerSliceKey = nextSliceKey
		nextRow.StudentSteps = nextStuSteps
		nextRow.StepScores = mustJSON(comp.nextSteps)
		nextRow.PartResults = comp.nextPartResults
		nextRow.StepScoresOverridden = comp.stepOverridden
		nextRow.ErrorTag = comp.nextErrTag
		nextRow.Score = comp.nextScore
		nextRow.Verdict = comp.nextVerdict
		nextRow.Status = comp.nextStatus
		nextRow.Comment = nextComment
		nextRow.Recheck = comp.nextRecheck
		nextRow.TeacherOverridden = true
		if comp.nextVerdict == "correct" {
			nextRow.WrongExcerptLatex = nil
		}
		nextRow.UpdatedAt = ts
		savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
		if err != nil {
			return patchOut{}, err
		}
		if req.Score != nil || req.Verdict != nil || req.StepScores != nil || req.StepScoreUpdate != nil ||
			req.Status != nil || req.PartStepUpdate != nil || req.PartResults != nil {
			audit := prevAudit.withDecision(live.Recheck, action)
			if err := updateRecheckAuditTx(r.Context(), tx, savedRow.ID, audit); err != nil {
				return patchOut{}, err
			}
		}
		if err := recordDecision(r.Context(), tx, savedRow, actor.ID, action, nil); err != nil {
			return patchOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
			OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: slot,
			Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
		}); err != nil {
			return patchOut{}, err
		}
		if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedRow, slot, ts, &retiredFigs, &retiredCorrs); err != nil {
			return patchOut{}, err
		}
		afterM, err := findMistakeForResultTx(r.Context(), qtx, liveBatch.OwnerID, savedRow)
		if err != nil {
			return patchOut{}, err
		}
		var afterStuM *MistakeRow
		var stuOwnerID *string
		if isReturnedStu && sub.StudentID != nil {
			sid := *sub.StudentID
			stuOwnerID = &sid
			afterStuM, err = findMistakeForResultTx(r.Context(), qtx, sid, savedRow)
			if err != nil {
				return patchOut{}, err
			}
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return patchOut{}, err
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, savedRow); err != nil {
			return patchOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return patchOut{}, err
		}
		return patchOut{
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
		Token: undoToken, Idempotent: req.PartStepUpdate != nil || req.PartResults != nil,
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
