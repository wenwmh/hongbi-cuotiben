package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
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
	choice, err := req.command()
	if err != nil {
		return err
	}
	if req.PartResults != nil {
		if err := validatePatchPartResultsReq(*req.PartResults); err != nil {
			return err
		}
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
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再处理复核分歧",
			"该答卷已发还给学生，无法处理复核分歧",
		); err != nil {
			return rcOut{}, err
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return rcOut{}, errConflict("本题正在处理中")
		}
		if req.ExpectedUpdatedAt != nil && !updatedAtEqual(*req.ExpectedUpdatedAt, live.UpdatedAt) {
			return rcOut{}, errConflict("该题刚刚已被修改，请刷新核对后再处理复核分歧")
		}
		var rc QuestionRecheck
		if !isNullJSON(live.Recheck) && json.Unmarshal(live.Recheck, &rc) != nil {
			return rcOut{}, errConflict("复核记录无效，请重新批改")
		}
		if rc.Status != "pending" && !((req.Action != "" || req.CandidateKey != "") && live.Status == "needs_review") {
			return rcOut{}, errConflict("该题当前没有待处理的复核分歧")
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
		nextRow, audit, err := req.applyReview(r.Context(), qtx, liveBatch, live, slot, rc, prevAudit, choice, ts, hasErrorTag, errorTagVal)
		if err != nil {
			return rcOut{}, err
		}
		if qno.IsPlaceholderQuestionNo(nextRow.QuestionNo) && nextRow.Status == "ok" {
			return rcOut{}, errConflict("题号尚未识别，请先修正为具体题号后再确认核清")
		}
		hasTeacherReg := false
		for _, reg := range parseAnswerRegions(live.AnswerRegions) {
			if reg.Source == "teacher" {
				hasTeacherReg = true
				break
			}
		}
		if req.Action == "" && !shouldPersistAnswerSlice(nextRow.Verdict, nextRow.Status, extractResultPositionWarning(live) != "", hasTeacherReg) {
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
		if err := updateRecheckAuditTx(r.Context(), tx, savedRow.ID, audit); err != nil {
			return rcOut{}, err
		}
		event := choice
		if req.CandidateKey != "" {
			event = req.CandidateKey
		}
		if err := recordDecision(r.Context(), tx, savedRow, actor.ID, event, nil); err != nil {
			return rcOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		// A hold changes the queue only. In particular, it must not reset mastery.
		if req.Action == "" {
			if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
				OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: slot,
				Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
			}); err != nil {
				return rcOut{}, err
			}
			if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedRow, slot, ts, &retiredFigs, &retiredCorrs); err != nil {
				return rcOut{}, err
			}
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
		Token: undoToken, Idempotent: true, StateOnly: req.Action != "",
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
