package classroom

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func (s *Service) handleStudentGetSubmittedFile(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	idx, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || idx < 0 {
		return errBadRequest("数据校验失败")
	}
	asgn, err := s.requireStudentEnrollment(r.Context(), actor.ID, aid)
	if err != nil {
		return err
	}
	as, err := s.q.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: actor.ID,
	})
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	files := parseSourceAssets(as.Files)
	if idx >= len(files) || s.store == nil {
		return errNotFound("记录不存在")
	}
	f := files[idx]
	data, err := s.store.Get(r.Context(), f.Key, storage.DefaultMaxBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("提交文件不存在")
		}
		return err
	}
	disp := buildContentDisposition("inline", f.Name, "submission"+cleanASCIIExt(f.Name))
	return serveBinary(w, r, f.Key, f.Mime, "private, no-store", disp, data)
}

func (s *Service) handleStudentGetResultFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	asgn, err := s.requireStudentEnrollment(r.Context(), actor.ID, aid)
	if err != nil {
		return err
	}
	batch, err := s.q.GetBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	as, err := s.q.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: actor.ID,
	})
	if err != nil || !batch.Published || as.State != "returned" || as.SubmissionID == nil {
		if err != nil && !db.IsNotFound(err) {
			return err
		}
		return errForbidden("没有权限")
	}
	sub, err := s.q.GetSubmissionByID(r.Context(), *as.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	qrRaw, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if deref(sub.StudentID) != actor.ID || sub.BatchID != batch.ID || qrRaw.SubmissionID != sub.ID {
		return errForbidden("没有权限")
	}
	qrs, err := withHistoricalIDs(r.Context(), s.q, []sqlcgen.ListQuestionResultsBySubmissionRow{sqlcgen.ListQuestionResultsBySubmissionRow(qrRaw)})
	if err != nil {
		return err
	}
	qr := qrs[0]
	slotID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
	var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
	if slotID != "" {
		pqs, pErr := s.q.ListPaperQuestionsLiteByIDs(r.Context(), []string{slotID})
		if pErr != nil {
			return pErr
		}
		if len(pqs) > 0 && pqs[0].PaperID == deref(batch.PaperID) {
			v := pqs[0]
			slotPtr = &v
		}
	}
	pq := matchingSlot(qr.QuestionID, slotPtr)
	qid := deref(qr.QuestionID)
	if qid == "" && pq != nil {
		qid = pq.QuestionID
	}
	figKey := ""
	if pq != nil {
		if figurepolicy.VectorOnly(pq.FigureKind) {
			return errForbidden("数理原图仅供教师核对")
		}
		figKey = deref(pq.FigureImageKey)
	}
	if figKey == "" && qid != "" {
		pqs, pErr := s.q.ListPoolQuestionsLiteByIDs(r.Context(), []string{qid})
		if pErr != nil {
			return pErr
		}
		if len(pqs) > 0 && pqs[0].OwnerID == batch.OwnerID {
			if figurepolicy.VectorOnly(pqs[0].FigureKind) {
				return errForbidden("数理原图仅供教师核对")
			}
			figKey = deref(pqs[0].FigureImageKey)
		}
	}
	if figKey == "" || s.store == nil {
		return errNotFound("原图配图不存在")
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
	return serveBinary(w, r, figKey, mimeType, "private, no-store", "", data)
}

func (s *Service) handleStudentGetPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	pageNum, err := strconv.Atoi(chi.URLParam(r, "page"))
	if err != nil || pageNum < 1 || pageNum > 200 {
		return errBadRequest("数据校验失败")
	}
	resMode := firstNonEmpty(strings.TrimSpace(r.URL.Query().Get("resolution")), "preview")
	if resMode != "preview" && resMode != "full" {
		return errBadRequest("数据校验失败")
	}
	asgn, err := s.requireStudentEnrollment(r.Context(), actor.ID, aid)
	if err != nil {
		return err
	}
	batch, err := s.q.GetBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	as, err := s.q.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: actor.ID,
	})
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if !batch.Published || as.State != "returned" {
		return errForbidden("没有权限")
	}
	if as.SubmissionID == nil || *as.SubmissionID == "" {
		return errNotFound("答卷尚未渲染页图")
	}
	sub, err := s.q.GetSubmissionByID(r.Context(), *as.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if deref(sub.StudentID) != actor.ID || sub.BatchID != batch.ID {
		return errForbidden("没有权限")
	}
	if int32(pageNum) > sub.PageCount {
		return errNotFound("页码不存在")
	}

	setID := firstNonEmpty(deref(sub.RenderedPageSetID), sub.ID)
	key := fmt.Sprintf("pages/submission/%s/p-%d-%s.jpg", setID, pageNum, resMode)
	dp, dpErr := s.q.GetSubmissionDocumentPage(r.Context(), sqlcgen.GetSubmissionDocumentPageParams{
		OwnerID: sub.ID, PageSetID: setID, PageIndex: int32(pageNum),
	})
	if dpErr != nil && !db.IsNotFound(dpErr) {
		return dpErr
	}
	if dpErr == nil {
		if resMode == "full" && dp.FullImageKey != "" {
			key = dp.FullImageKey
		} else if resMode == "preview" && dp.PreviewImageKey != "" {
			key = dp.PreviewImageKey
		} else if dp.FullImageKey != "" {
			key = dp.FullImageKey
		}
	}
	if s.store == nil {
		return errNotFound("答卷页图不存在")
	}
	data, err := s.store.Get(r.Context(), key, storage.DefaultMaxBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("答卷页图不存在")
		}
		return err
	}
	return serveBinary(w, r, key, "image/jpeg", "private, no-store", "", data)
}

func (s *Service) verifyStudentExportVisibility(
	ctx context.Context,
	studentID, assignmentID, expectedSubID string,
) (sqlcgen.Assignment, sqlcgen.GetBatchByIDRow, sqlcgen.AssignmentSubmission, error) {
	asgn, err := s.requireStudentEnrollment(ctx, studentID, assignmentID)
	if err != nil {
		return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{}, err
	}
	batch, err := s.q.GetBatchByID(ctx, asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{}, errNotFound("记录不存在")
		}
		return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{}, err
	}
	as, err := s.q.GetAssignmentSubmissionByStudent(ctx, sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: studentID,
	})
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{}, errNotFound("记录不存在")
		}
		return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{}, err
	}
	if !batch.Published || as.State != "returned" || as.SubmissionID == nil ||
		(expectedSubID != "" && *as.SubmissionID != expectedSubID) {
		return sqlcgen.Assignment{}, sqlcgen.GetBatchByIDRow{}, sqlcgen.AssignmentSubmission{},
			errConflict("作业尚未发还或暂未开放成绩查看，暂不可导出批注卷")
	}
	return asgn, batch, as, nil
}

func (s *Service) handleStudentExportPDF(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	mode := firstNonEmpty(strings.TrimSpace(r.URL.Query().Get("mode")), "compact")
	if mode != "compact" && mode != "detailed" {
		return errBadRequest("数据校验失败")
	}
	if ok, retry := s.pdfExportLimiter.take("pdf-exp:" + actor.ID); !ok {
		return errTooMany("导出请求过于频繁，请稍后重试", retry)
	}

	_, batch, as, err := s.verifyStudentExportVisibility(r.Context(), actor.ID, aid, "")
	if err != nil {
		return err
	}
	sub, err := s.q.GetSubmissionByID(r.Context(), *as.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if deref(sub.StudentID) != actor.ID || sub.BatchID != batch.ID {
		return errForbidden("没有权限")
	}

	// Anti-leak redline: force mode="compact" whenever batch.ShowAnswers == false!
	effectiveMode := mode
	if !batch.ShowAnswers {
		effectiveMode = "compact"
	}
	pdfBytes, err := s.exportSubmissionPDF(r.Context(), sub.ID, effectiveMode)
	if err != nil {
		return err
	}

	// Post-render TOCTOU guard: re-verify published && returned && showAnswers before streaming bytes!
	liveAsgn, liveBatch, _, err := s.verifyStudentExportVisibility(r.Context(), actor.ID, aid, sub.ID)
	if err != nil {
		return err
	}
	if effectiveMode == "detailed" && !liveBatch.ShowAnswers {
		pdfBytes, err = s.exportSubmissionPDF(r.Context(), sub.ID, "compact")
		if err != nil {
			return err
		}
		liveAsgn, liveBatch, _, err = s.verifyStudentExportVisibility(r.Context(), actor.ID, aid, sub.ID)
		if err != nil {
			return err
		}
	}

	disp := buildContentDisposition("attachment", firstNonEmpty(liveAsgn.Title, liveBatch.Title)+"-"+sub.Label+"-批注卷.pdf", "graded.pdf")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Disposition", disp)
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Length", strconv.Itoa(len(pdfBytes)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pdfBytes)
	return nil
}
