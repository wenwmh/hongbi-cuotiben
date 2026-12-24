package classroom

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func (s *Service) handleClassStudentMistakeFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "studentId"))
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	cls, err := s.q.GetClassByID(r.Context(), cid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}
	if _, err := s.q.GetMembershipByClassAndStudent(r.Context(), sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: cls.ID, StudentID: sid,
	}); err != nil {
		if db.IsNotFound(err) {
			return errNotFound("该学生不属于当前班级")
		}
		return err
	}
	qrRaw, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("未找到对应错题记录")
		}
		return err
	}
	sub, err := s.q.GetSubmissionByID(r.Context(), qrRaw.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("未找到对应错题记录")
		}
		return err
	}
	if deref(sub.StudentID) != sid {
		return errNotFound("未找到对应错题记录")
	}
	batch, err := s.q.GetBatchByID(r.Context(), sub.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("未找到对应错题记录")
		}
		return err
	}
	if batch.OwnerID != cls.OwnerID || deref(batch.ClassID) != cls.ID {
		return errNotFound("未找到对应错题记录")
	}

	enrichedQRs, err := withHistoricalIDs(r.Context(), s.q, []sqlcgen.ListQuestionResultsBySubmissionRow{
		sqlcgen.ListQuestionResultsBySubmissionRow(qrRaw),
	})
	if err != nil {
		return err
	}
	qrConv := enrichedQRs[0]

	tmRows, err := s.q.ListMistakesLiteByOwnerAndResultIDs(r.Context(), sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
		OwnerID: cls.OwnerID, Column2: []string{qrConv.ID},
	})
	if err != nil {
		return err
	}
	smRows, err := s.q.ListMistakesLiteByOwnerAndResultIDs(r.Context(), sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
		OwnerID: sid, Column2: []string{qrConv.ID},
	})
	if err != nil {
		return err
	}
	var tmPtr, smPtr *sqlcgen.GetMistakeLiteByIDRow
	if len(tmRows) > 0 {
		v := sqlcgen.GetMistakeLiteByIDRow(tmRows[0])
		tmPtr = &v
	}
	if len(smRows) > 0 {
		v := sqlcgen.GetMistakeLiteByIDRow(smRows[0])
		smPtr = &v
	}

	pqID := firstNonEmpty(deref(qrConv.PaperQuestionID), deref(qrConv.PaperItemID))
	if pqID == "" && tmPtr != nil {
		pqID = deref(tmPtr.PaperQuestionID)
	}
	if pqID == "" && smPtr != nil {
		pqID = deref(smPtr.PaperQuestionID)
	}
	var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
	if pqID != "" {
		pqs, pErr := s.q.ListPaperQuestionsLiteByIDs(r.Context(), []string{pqID})
		if pErr != nil {
			return pErr
		}
		if len(pqs) > 0 && pqs[0].OwnerID == cls.OwnerID {
			v := pqs[0]
			slotPtr = &v
		}
	}
	qid := deref(qrConv.QuestionID)
	if qid == "" && tmPtr != nil {
		qid = deref(tmPtr.QuestionID)
	}
	if qid == "" && smPtr != nil {
		qid = deref(smPtr.QuestionID)
	}
	if qid == "" && slotPtr != nil {
		qid = deref(slotPtr.QuestionID)
	}

	// Fallback by (studentId, questionId) when returned (e.g. >100 attempts rolled off history_result_ids).
	if smPtr == nil && qid != "" {
		if returned, rErr := s.isSubmissionReturnedToStudent(r.Context(), batch.ID, sub.ID, sid); rErr != nil {
			return rErr
		} else if returned {
			byQ, qErr := s.q.ListMistakesLiteByOwnerAndQuestionIDs(r.Context(), sqlcgen.ListMistakesLiteByOwnerAndQuestionIDsParams{
				OwnerID: sid, Column2: []string{qid},
			})
			if qErr != nil {
				return qErr
			}
			if len(byQ) > 0 {
				v := sqlcgen.GetMistakeLiteByIDRow(byQ[0])
				smPtr = &v
			}
		}
	}

	validPQ := matchingSlot(strPtrOrNil(qid), slotPtr)
	var poolPtr *sqlcgen.ListPoolQuestionsLiteByIDsRow
	if qid != "" && validPQ == nil {
		pqs, pErr := s.q.ListPoolQuestionsLiteByIDs(r.Context(), []string{qid})
		if pErr != nil {
			return pErr
		}
		if len(pqs) > 0 && pqs[0].OwnerID == cls.OwnerID {
			v := pqs[0]
			poolPtr = &v
		}
	}

	var figKey string
	if tmPtr != nil {
		hm := historicalMistakeView(*tmPtr, &qrConv, slotPtr, poolPtr)
		figKey = deref(hm.FigureImageKey)
	}
	if figKey == "" && validPQ != nil {
		figKey = deref(validPQ.FigureImageKey)
	}
	if figKey == "" && poolPtr != nil {
		figKey = deref(poolPtr.FigureImageKey)
	}
	if figKey == "" && smPtr != nil {
		hm := historicalMistakeView(*smPtr, &qrConv, slotPtr, poolPtr)
		figKey = deref(hm.FigureImageKey)
	}
	if figKey == "" || s.store == nil {
		return errNotFound("该错题没有原图配图")
	}
	data, err := s.store.Get(r.Context(), figKey, maxFigureServingBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("原图配图不存在")
		}
		return err
	}
	mimeType := assets.DetectServingMime(data)
	if !strings.HasPrefix(mimeType, "image/") {
		mimeType = "image/jpeg"
	}
	return serveBinary(w, r, figKey, mimeType, "private, max-age=300", "", data)
}

func (s *Service) isSubmissionReturnedToStudent(ctx context.Context, batchID, subID, studentID string) (bool, error) {
	asgns, err := s.q.ListAssignmentsByBatchIDs(ctx, []string{batchID})
	if err != nil {
		return false, err
	}
	if len(asgns) == 0 {
		return false, nil
	}
	asgnIDs := make([]string, len(asgns))
	for i, a := range asgns {
		asgnIDs[i] = a.ID
	}
	asRows, err := s.q.ListStudentAssignmentSubmissions(ctx, sqlcgen.ListStudentAssignmentSubmissionsParams{
		StudentID: studentID, Column2: asgnIDs,
	})
	if err != nil {
		return false, err
	}
	for _, as := range asRows {
		if as.State == "returned" && deref(as.SubmissionID) == subID {
			return true, nil
		}
	}
	return false, nil
}
