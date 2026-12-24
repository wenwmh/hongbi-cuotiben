package grading

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func (s *Service) handleExportSubmissionPDF(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	mode := strings.TrimSpace(r.URL.Query().Get("mode"))
	if mode == "" {
		mode = "compact"
	}
	if mode != "compact" && mode != "detailed" {
		return errBadRequest("数据校验失败")
	}
	sub, b, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	pdfBytes, err := s.exportSubmissionPDF(r.Context(), sub.ID, mode)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", contentDispositionAttachment(fmt.Sprintf("%s-%s-批注卷.pdf", b.Title, sub.Label), "graded.pdf"))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pdfBytes)
	return nil
}

func (s *Service) exportSubmissionPDF(ctx context.Context, subID, mode string) ([]byte, error) {
	if s.store == nil {
		return nil, errConflict("存储服务未配置")
	}
	type subSnap struct {
		sub     sqlcgen.Submission
		results []sqlcgen.QuestionResult
	}
	snap, err := withTransientRetry(ctx, func() (subSnap, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return subSnap{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)
		sub, err := qtx.LockSubmissionByID(ctx, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return subSnap{}, errNotFound("记录不存在")
			}
			return subSnap{}, err
		}
		if sub.Status != "done" {
			return subSnap{}, errConflict("批改尚未完成")
		}
		results, err := qtx.ListQuestionResultsBySubmissionID(ctx, subID)
		if err != nil {
			return subSnap{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return subSnap{}, err
		}
		return subSnap{sub: sub, results: results}, nil
	})
	if err != nil {
		return nil, err
	}
	sub := snap.sub
	results := snap.results

	cachedKey := sub.ExportKey
	if mode == "detailed" {
		cachedKey = sub.ExportDetailedKey
	}
	hasUnlocated := false
	for _, qr := range results {
		if isUnlocatedMissedResult(qr) {
			hasUnlocated = true
			break
		}
	}
	cachePrefix := "exports/" + subID + "/"
	if cachedKey != nil && *cachedKey != "" && (strings.HasPrefix(*cachedKey, cachePrefix+mode+"-") || !hasUnlocated) {
		cached, gErr := s.store.Get(ctx, *cachedKey, pdfMaxResponseBytes)
		if gErr != nil {
			if errors.Is(gErr, storage.ErrNotFound) {
				live, lErr := s.q.GetSubmissionByID(ctx, subID)
				if lErr != nil {
					return nil, errConflict("答卷已更新，请重新导出")
				}
				liveKey := live.ExportKey
				if mode == "detailed" {
					liveKey = live.ExportDetailedKey
				}
				if derefStr(liveKey) != *cachedKey {
					return nil, errConflict("答卷已更新，请重新导出")
				}
			}
			return nil, gErr
		}
		stillCurrent, cErr := s.verifyExportCacheCurrent(ctx, subID, sub.UpdatedAt, mode, *cachedKey, results)
		if cErr != nil {
			return nil, cErr
		}
		if !stillCurrent {
			return nil, errConflict("答卷已更新，请重新导出")
		}
		return cached, nil
	}

	if s.pdfClient == nil {
		return nil, errConflict("PDF 批注服务未配置")
	}
	sources := parseSourceAssets(sub.SourceFiles)
	if len(sources) == 0 {
		return nil, errConflict("答卷缺少原卷文件")
	}
	docs := make([][]byte, 0, len(sources))
	offset := 0
	var annotatedBytes int64
	for _, f := range sources {
		input, gErr := s.store.Get(ctx, f.Key, assets.MaxPDFSingleFileBytes)
		if gErr != nil {
			return nil, gErr
		}
		pages := 1
		if len(sources) == 1 && sub.PageCount > 0 {
			pages = int(sub.PageCount)
		} else if f.Mime == "application/pdf" {
			pc, pErr := s.pdfClient.PageCount(ctx, input, f.Mime)
			if pErr != nil {
				return nil, pErr
			}
			pages = pc
		}
		marks := make([]PDFAnnotation, 0)
		for _, qr := range results {
			if !isUnlocatedMissedResult(qr) && int(qr.Page) > offset && int(qr.Page) <= offset+pages {
				marks = append(marks, PDFAnnotation{
					Page:    int(qr.Page) - offset,
					AnchorY: qr.AnchorY,
					Text:    formatAnnotationText(qr, mode),
				})
			}
		}
		var header *string
		if offset == 0 {
			h := fmt.Sprintf("总分：%s/%s", formatScoreOrReview(sub.TotalScore), formatCompactNumber(sub.MaxScore))
			header = &h
		}
		doc, aErr := s.pdfClient.Annotate(ctx, input, f.Mime, marks, header)
		if aErr != nil {
			return nil, aErr
		}
		annotatedBytes += int64(len(doc))
		if annotatedBytes > pdfMaxResponseBytes {
			return nil, errConflict("批注 PDF 超出大小限制")
		}
		docs = append(docs, doc)
		offset += pages
	}

	var output []byte
	if len(docs) == 1 {
		output = docs[0]
	} else {
		output, err = s.pdfClient.Merge(ctx, docs)
		if err != nil {
			return nil, err
		}
	}

	newKey := fmt.Sprintf("%s%s-%s.pdf", cachePrefix, mode, uuid.NewString())
	if err := s.store.Put(ctx, newKey, output); err != nil {
		return nil, err
	}
	outcome, err := s.commitExportCacheKey(ctx, subID, sub.UpdatedAt, mode, cachedKey, newKey, results)
	if err != nil {
		_ = s.store.Delete(context.Background(), newKey)
		return nil, err
	}
	if outcome == "saved" && cachedKey != nil && *cachedKey != "" {
		_ = s.store.Delete(context.Background(), *cachedKey)
	}
	if outcome != "saved" {
		_ = s.store.Delete(context.Background(), newKey)
	}
	if outcome == "stale" {
		return nil, errConflict("答卷已更新，请重新导出")
	}
	return output, nil
}

func (s *Service) verifyExportCacheCurrent(
	ctx context.Context,
	subID string,
	expectedUpdatedAt time.Time,
	mode, cachedKey string,
	results []sqlcgen.QuestionResult,
) (bool, error) {
	return withTransientRetry(ctx, func() (bool, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return false, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)
		live, err := qtx.LockSubmissionByID(ctx, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return false, nil
			}
			return false, err
		}
		liveKey := live.ExportKey
		if mode == "detailed" {
			liveKey = live.ExportDetailedKey
		}
		if live.Status != "done" || !live.UpdatedAt.Equal(expectedUpdatedAt) || derefStr(liveKey) != cachedKey {
			return false, nil
		}
		cur, err := qtx.ListQuestionResultsBySubmissionID(ctx, subID)
		if err != nil {
			return false, err
		}
		if !resultsSnapshotEqual(cur, results) {
			return false, nil
		}
		return true, tx.Commit(ctx)
	})
}

func (s *Service) commitExportCacheKey(
	ctx context.Context,
	subID string,
	expectedUpdatedAt time.Time,
	mode string,
	prevKey *string,
	newKey string,
	results []sqlcgen.QuestionResult,
) (string, error) {
	return withTransientRetry(ctx, func() (string, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return "", err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)
		live, err := qtx.LockSubmissionByID(ctx, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return "stale", nil
			}
			return "", err
		}
		if live.Status != "done" || !live.UpdatedAt.Equal(expectedUpdatedAt) {
			return "stale", nil
		}
		cur, err := qtx.ListQuestionResultsBySubmissionID(ctx, subID)
		if err != nil {
			return "", err
		}
		if !resultsSnapshotEqual(cur, results) {
			return "stale", nil
		}
		liveKey := live.ExportKey
		if mode == "detailed" {
			liveKey = live.ExportDetailedKey
		}
		if derefStr(liveKey) != derefStr(prevKey) {
			return "concurrent_same_version", tx.Commit(ctx)
		}
		if mode == "detailed" {
			if err := qtx.SetSubmissionExportDetailedKey(ctx, sqlcgen.SetSubmissionExportDetailedKeyParams{
				ID: subID, ExportDetailedKey: &newKey,
			}); err != nil {
				return "", err
			}
		} else {
			if err := qtx.SetSubmissionExportKey(ctx, sqlcgen.SetSubmissionExportKeyParams{
				ID: subID, ExportKey: &newKey,
			}); err != nil {
				return "", err
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return "", err
		}
		return "saved", nil
	})
}
