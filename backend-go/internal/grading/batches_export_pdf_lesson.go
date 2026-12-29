package grading

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools/pdfexport"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func (s *Service) handleLessonPDF(w http.ResponseWriter, r *http.Request, sub sqlcgen.Submission, b sqlcgen.Batch) error {
	ctx := r.Context()
	query := r.URL.Query()
	id, err := validateID(query.Get("resultId"))
	if err != nil {
		return err
	}
	if sub.Status != "done" {
		return errConflict("批改尚未完成")
	}
	qr, err := s.q.GetQuestionResultByID(ctx, id)
	if db.IsNotFound(err) || (err == nil && qr.SubmissionID != sub.ID) {
		return errNotFound("题目不存在")
	}
	if err != nil {
		return err
	}
	if s.pyTools == nil || s.store == nil {
		return errConflict("讲评单服务未配置")
	}
	release, err := s.acquireExportSlot(ctx)
	if err != nil {
		return err
	}
	defer release()
	subs := []sqlcgen.Submission{sub}
	if err = s.applyStudentNames(ctx, subs); err != nil {
		return err
	}
	brand := config.ResolveBrand(func(keys ...string) string {
		for _, key := range keys {
			if val, ok := os.LookupEnv(key); ok {
				return val
			}
		}
		return ""
	})
	report := pytools.LessonReport{
		Brand: brand.Name, Batch: b.Title, Student: subs[0].Label, QuestionNo: qr.QuestionNo,
		Work: qr.StudentAnswerLatex, Diagnosis: pdfexport.Mastery(qr.Verdict),
	}
	if qr.MaxScore > 0 {
		report.Diagnosis += "  " + formatScoreOrReview(qr.Score) + "/" + formatCompactNumber(&qr.MaxScore)
	}
	if qr.Comment != "" {
		report.Diagnosis += " · " + qr.Comment
	}
	if report.Work == "" {
		report.Work = derefStr(qr.SelectedOption)
	}
	if report.Work == "" {
		report.Work = strings.Join(parseStringSlice(qr.StudentSteps), "\n")
	}
	for i, p := range parsePartResults(qr.PartResults) {
		report.Parts = append(report.Parts, pdfexport.PartSummary(p, i, true))
	}
	if report.Work == "" {
		report.Work = "请对照原卷回顾作答。"
	}
	question, err := s.lessonQuestion(ctx, b, qr)
	if err != nil {
		return err
	}
	addLessonQuestion(&report, question)
	report.Evidence, err = s.lessonEvidence(ctx, sub, qr, query.Get("page"))
	if err != nil {
		return err
	}
	if err = s.lessonPractice(ctx, b.OwnerID, qr.ID, query.Get("practice"), &report); err != nil {
		return err
	}
	prepareLessonReport(&report)
	data, err := s.pyTools.LessonPDF(ctx, report)
	if err != nil {
		switch pytools.StatusCode(err) {
		case 413:
			return errPayloadTooLarge("讲评单图片过大")
		case 422:
			return errConflict("讲评单文字或图片无法排入四页，请检查内容或使用浏览器打印")
		}
		return &StatusError{Status: 502, Message: "讲评单排版失败，请稍后重试"}
	}
	live, err := s.q.GetSubmissionByID(ctx, sub.ID)
	if err != nil || live.Status != "done" || !live.UpdatedAt.Equal(sub.UpdatedAt) {
		return errConflict("答卷已更新，请重新导出")
	}
	current, err := s.q.GetQuestionResultByID(ctx, id)
	if err != nil || current.SubmissionID != sub.ID || !current.UpdatedAt.Equal(qr.UpdatedAt) {
		return errConflict("题目已更新，请重新导出")
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", contentDispositionAttachment(fmt.Sprintf("%s-%s-第%s题-讲评单.pdf", b.Title, report.Student, qr.QuestionNo), "lesson.pdf"))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, err = w.Write(data)
	return err
}

// Match lesson_report.LessonReport limits before serializing legacy question data.
func prepareLessonReport(report *pytools.LessonReport) {
	clean := func(raw string, limit int) string {
		return truncateAnnotationCodePoints(pdfexport.CleanText(raw), limit, true)
	}
	report.Brand = clean(report.Brand, 64)
	if report.Brand == "" {
		report.Brand = "红笔错题本"
	}
	report.Batch = clean(report.Batch, 200)
	report.Student = clean(report.Student, 128)
	report.QuestionNo = clean(report.QuestionNo, 100)
	if report.QuestionNo == "" {
		report.QuestionNo = "?"
	}
	for _, field := range []*string{&report.Stem, &report.Work, &report.Diagnosis, &report.Answer, &report.Practice, &report.PracticeAnswer} {
		*field = clean(*field, 16000)
	}
	report.Parts = report.Parts[:min(len(report.Parts), 20)]
	report.Steps = report.Steps[:min(len(report.Steps), 100)]
	for _, items := range [][]string{report.Parts, report.Steps} {
		for i, item := range items {
			items[i] = clean(item, 16000)
		}
	}
	// Cutting XML in the middle would create an invalid asset.
	report.Figures = slices.DeleteFunc(report.Figures, func(svg string) bool {
		return len(svg) > 512000 || strings.TrimSpace(svg) == ""
	})
	report.Figures = report.Figures[:min(len(report.Figures), 8)]
}

func (s *Service) lessonEvidence(ctx context.Context, sub sqlcgen.Submission, qr sqlcgen.QuestionResult, selected string) ([]byte, error) {
	const limit = 10 << 20
	pages := parseIntSlice(qr.Pages)
	number := int(qr.Page)
	if selected != "" {
		n, err := strconv.Atoi(selected)
		if err != nil || !slices.Contains(pages, n) || n < 1 || n > int(sub.PageCount) {
			return nil, errBadRequest("原卷页码不属于本题")
		}
		number = n
	}
	if isUnlocatedMissedResult(qr) {
		return nil, nil
	}
	if key := derefStr(qr.AnswerSliceKey); key != "" && len(pages) == 1 {
		data, err := s.store.Get(ctx, key, limit)
		if !errors.Is(err, storage.ErrNotFound) {
			return data, err
		}
	}
	if !slices.Contains(pages, number) {
		number = pages[0]
	}
	page, err := s.lookupSubmissionPage(ctx, sub, number)
	if err != nil {
		return nil, err
	}
	_, data, err := page.Read(ctx, s.store, "full", limit)
	if errors.Is(err, storage.ErrNotFound) {
		return nil, nil
	}
	return data, err
}

func (s *Service) lessonPractice(ctx context.Context, ownerID, id, selected string, report *pytools.LessonReport) error {
	index := 0
	if selected != "" {
		n, err := strconv.Atoi(selected)
		if err != nil || n < -1 {
			return errBadRequest("迁移题序号无效")
		}
		index = n
	}
	report.Practice = "请根据原题改变一个已知条件，写出新题并重新求解。"
	report.PracticeAnswer = "核对新条件、推导过程和结论，代回检验。"
	if index < 0 {
		return nil
	}
	rows, err := s.q.ListMistakesByOwnerAndResultID(ctx, sqlcgen.ListMistakesByOwnerAndResultIDParams{OwnerID: ownerID, QuestionResultID: &id})
	if err != nil {
		return err
	}
	for _, row := range rows {
		var items []struct{ StemLatex, AnswerLatex string }
		if json.Unmarshal(row.SimilarItems, &items) != nil {
			continue
		}
		for _, item := range items {
			if strings.TrimSpace(item.StemLatex) == "" {
				continue
			}
			if index == 0 {
				report.Practice = item.StemLatex
				report.PracticeAnswer = item.AnswerLatex
				if report.PracticeAnswer == "" {
					report.PracticeAnswer = "请与老师核对解答。"
				}
				return nil
			}
			index--
		}
	}
	if selected != "" {
		return errConflict("迁移题已更新，请重新选择")
	}
	return nil
}
