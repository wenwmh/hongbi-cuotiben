package grading

import (
	"archive/zip"
	"bytes"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

const maxBatchZipBytes int64 = 128_000_000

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
		pdfs, err := s.generateBatchPDFs(r, doneSubs, mode, pdfMaxResponseBytes)
		if err != nil {
			return err
		}
		var merged []byte
		if len(pdfs) == 1 {
			merged = pdfs[0]
		} else {
			if s.pdfClient == nil {
				return errConflict("PDF 批注服务未配置")
			}
			merged, err = s.pdfClient.Merge(r.Context(), pdfs)
			if err != nil {
				return err
			}
		}
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-批注卷.pdf", "grades.pdf"))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(merged)
		return nil
	}

	csvStr := buildBatchGradesCSV(subs, resBySub)
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-成绩.csv", "grades.csv"))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(csvStr))
		return nil
	}

	// format == "zip"
	pdfs, err := s.generateBatchPDFs(r, doneSubs, mode, maxBatchZipBytes-int64(len(csvStr)))
	if err != nil {
		return err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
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
	padWidth := max(2, len(strconv.Itoa(len(doneSubs))))
	for i, sub := range doneSubs {
		idx := fmt.Sprintf("%0*d", padWidth, i+1)
		safe := sanitizeZipEntrySegment(sub.Label, sub.ID)
		name := allocateZipName(used, idx+"_"+safe, ".pdf")
		if err := writeEntry(name, pdfs[i]); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", contentDispositionAttachment(b.Title+"-成绩.zip", "grades.zip"))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
	return nil
}

func (s *Service) generateBatchPDFs(r *http.Request, doneSubs []sqlcgen.Submission, mode string, maxTotal int64) ([][]byte, error) {
	if len(doneSubs) == 0 {
		return nil, nil
	}
	pdfs := make([][]byte, len(doneSubs))
	var mu sync.Mutex
	var totalBytes int64
	var firstErr error
	nextIdx := 0

	workers := min(2, len(doneSubs))
	var wg sync.WaitGroup
	wg.Add(workers)
	for wIdx := 0; wIdx < workers; wIdx++ {
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if firstErr != nil || nextIdx >= len(doneSubs) {
					mu.Unlock()
					return
				}
				i := nextIdx
				nextIdx++
				mu.Unlock()

				pdf, err := s.exportSubmissionPDF(r.Context(), doneSubs[i].ID, mode)
				mu.Lock()
				if err != nil {
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
					return
				}
				totalBytes += int64(len(pdf))
				if totalBytes >= maxTotal {
					if firstErr == nil {
						firstErr = errConflict("批量导出超出大小限制，请分卷下载")
					}
					mu.Unlock()
					return
				}
				pdfs[i] = pdf
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return pdfs, nil
}
