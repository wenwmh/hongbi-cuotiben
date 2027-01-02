package grading

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

// Prefer the roster name in teacher-facing views without modifying stored upload labels.
func (s *Service) applyStudentNames(ctx context.Context, subs []sqlcgen.Submission) error {
	var ids []string
	for _, sub := range subs {
		if sub.StudentID != nil {
			ids = append(ids, *sub.StudentID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.q.ListStudentNames(ctx, ids)
	if err != nil {
		return err
	}
	names := make(map[string]string, len(rows))
	for _, row := range rows {
		names[row.ID] = row.DisplayName
	}
	for i, sub := range subs {
		if sub.StudentID != nil && names[*sub.StudentID] != "" {
			subs[i].Label = names[*sub.StudentID]
		}
	}
	return nil
}

const maxBatchZipBytes int64 = 128_000_000

func (s *Service) acquireExportSlot(ctx context.Context) (func(), error) {
	if s.exportSem == nil {
		return func() {}, nil
	}
	select {
	case s.exportSem <- struct{}{}:
		return func() { <-s.exportSem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) handleExportBatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	format := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "format")))
	if format != "csv" && format != "json" && format != "zip" && format != "pdf" {
		return errBadRequest("不支持的导出格式")
	}
	mode := strings.TrimSpace(r.URL.Query().Get("mode"))
	if mode == "" {
		mode = "compact"
	}
	if mode != "compact" && mode != "detailed" {
		return errBadRequest("数据校验失败")
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	subs, err := s.q.ListSubmissionsByBatchID(r.Context(), b.ID)
	if err != nil {
		return err
	}
	if err := s.applyStudentNames(r.Context(), subs); err != nil {
		return err
	}
	sort.Slice(subs, func(i, j int) bool {
		if !subs[i].CreatedAt.Equal(subs[j].CreatedAt) {
			return subs[i].CreatedAt.Before(subs[j].CreatedAt)
		}
		if subs[i].Label != subs[j].Label {
			return subs[i].Label < subs[j].Label
		}
		return subs[i].ID < subs[j].ID
	})

	doneSubIDs := make([]string, 0)
	doneSubs := make([]sqlcgen.Submission, 0)
	for _, sub := range subs {
		if sub.Status == "done" {
			doneSubIDs = append(doneSubIDs, sub.ID)
			doneSubs = append(doneSubs, sub)
		}
	}
	resBySub := make(map[string][]sqlcgen.QuestionResult)
	if len(doneSubIDs) > 0 {
		allRes, err := s.q.ListQuestionResultsBySubmissionIDs(r.Context(), doneSubIDs)
		if err != nil {
			return err
		}
		for _, qr := range allRes {
			resBySub[qr.SubmissionID] = append(resBySub[qr.SubmissionID], qr)
		}
	}

	if format == "json" {
		type subExport struct {
			SubmissionView
			Results []QuestionResultView `json:"results"`
		}
		items := make([]subExport, 0, len(subs))
		for _, sub := range subs {
			qrs := resBySub[sub.ID]
			views := make([]QuestionResultView, 0, len(qrs))
			for _, qr := range qrs {
				views = append(views, toQuestionResultView(qr))
			}
			items = append(items, subExport{SubmissionView: toSubmissionView(sub), Results: views})
		}
		w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-成绩.json", "grades.json"))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		s.bridge.WriteJSON(w, http.StatusOK, map[string]any{
			"batch":       s.maskAutoDraftBatch(r.Context(), b),
			"submissions": items,
		})
		return nil
	}

	if format == "pdf" {
		if len(doneSubs) == 0 {
			return errConflict("暂无已完成批改的答卷可导出")
		}
		release, err := s.acquireExportSlot(r.Context())
		if err != nil {
			return err
		}
		defer release()

		if len(doneSubs) == 1 {
			single, err := s.exportSubmissionPDF(r.Context(), doneSubs[0].ID, mode)
			if err != nil {
				return err
			}
			w.Header().Set("Content-Type", "application/pdf")
			w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-批注卷.pdf", "grades.pdf"))
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(single)
			return nil
		}
		if s.pdfClient == nil {
			return errConflict("PDF 批注服务未配置")
		}
		tmpPaths, cleanup, err := s.spoolBatchPDFsToTemp(r.Context(), doneSubs, mode, pdfMaxResponseBytes)
		if err != nil {
			return err
		}
		defer cleanup()
		merged, err := s.pdfClient.MergeFiles(r.Context(), tmpPaths)
		if err != nil {
			return err
		}
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-批注卷.pdf", "grades.pdf"))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(merged)
		return nil
	}

	var slots []sqlcgen.PaperItem
	if b.PaperID != nil {
		slots, err = s.q.ListPaperItemsByPaperID(r.Context(), *b.PaperID)
		if err != nil {
			return err
		}
	}
	heldIDs, err := s.listHeldResultIDs(r.Context(), doneSubIDs)
	if err != nil {
		return err
	}
	anomalySubs, err := listAnomalySubIDs(r.Context(), s.pool, doneSubIDs)
	if err != nil {
		return err
	}
	csvStr := buildBatchGradesCSVWithState(subs, resBySub, slots, heldIDs, anomalySubs)
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-成绩.csv", "grades.csv"))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(csvStr))
		return nil
	}

	// format == "zip": stream one submission PDF at a time into a workDir temp ZIP file to cap RAM to O(1 PDF).
	release, err := s.acquireExportSlot(r.Context())
	if err != nil {
		return err
	}
	defer release()

	tmpFile, _, cleanupZip, err := s.createGradingSpoolFile("hongbi-batch-zip-", ".zip")
	if err != nil {
		return err
	}
	defer cleanupZip()

	zw := zip.NewWriter(tmpFile)
	writeEntry := func(name string, data []byte) error {
		fh := &zip.FileHeader{Name: name, Method: zip.Store}
		ew, err := zw.CreateHeader(fh)
		if err != nil {
			return err
		}
		_, err = ew.Write(data)
		return err
	}
	used := map[string]bool{"grades.csv": true}
	if err := writeEntry("grades.csv", []byte(csvStr)); err != nil {
		return err
	}
	totalBytes := int64(len(csvStr))
	padWidth := max(2, len(strconv.Itoa(len(doneSubs))))
	for i, sub := range doneSubs {
		pdf, err := s.exportSubmissionPDF(r.Context(), sub.ID, mode)
		if err != nil {
			return err
		}
		totalBytes += int64(len(pdf))
		if totalBytes >= maxBatchZipBytes {
			return errConflict("批量导出超出大小限制，请分卷下载")
		}
		idx := fmt.Sprintf("%0*d", padWidth, i+1)
		safe := sanitizeZipEntrySegment(sub.Label, sub.ID)
		name := allocateZipName(used, idx+"_"+safe, ".pdf")
		if err := writeEntry(name, pdf); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	st, err := tmpFile.Stat()
	if err != nil {
		return err
	}
	if st.Size() > maxBatchZipBytes {
		return errConflict("批量导出超出大小限制，请分卷下载")
	}
	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-成绩.zip", "grades.zip"))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusOK)
	streamGradingSpoolToHTTP(r.Context(), w, tmpFile, st.Size())
	return nil
}

func (s *Service) spoolBatchPDFsToTemp(
	ctx context.Context,
	doneSubs []sqlcgen.Submission,
	mode string,
	maxTotal int64,
) ([]string, func(), error) {
	paths := make([]string, 0, len(doneSubs))
	cleanups := make([]func(), 0, len(doneSubs))
	cleanup := func() {
		for _, fn := range cleanups {
			fn()
		}
	}
	var totalBytes int64
	for _, sub := range doneSubs {
		pdf, err := s.exportSubmissionPDF(ctx, sub.ID, mode)
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		totalBytes += int64(len(pdf))
		if totalBytes >= maxTotal {
			cleanup()
			return nil, nil, errConflict("批量导出超出大小限制，请分卷下载")
		}
		f, p, fn, err := s.createGradingSpoolFile("hongbi-batch-pdf-", ".pdf")
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		paths = append(paths, p)
		cleanups = append(cleanups, fn)
		_, wErr := f.Write(pdf)
		cErr := f.Close()
		if wErr != nil {
			cleanup()
			return nil, nil, wErr
		}
		if cErr != nil {
			cleanup()
			return nil, nil, cErr
		}
	}
	return paths, cleanup, nil
}
