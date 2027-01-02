package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools/pdfexport"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

var (
	verdictSymbol = map[string]string{
		"correct": "✓",
		"partial": "△",
		"wrong":   "×",
		"blank":   "×",
		"review":  "?",
	}
	errorTagLabel = map[string]string{
		"calculation": "计算错误",
		"concept":     "概念/公式错误",
		"reading":     "审题偏差",
		"case_miss":   "漏讨论/漏解",
		"strategy":    "思路受阻",
		"blank":       "未作答",
		"other":       "其他问题",
	}
)

func sanitizeAnnotationSeg(raw string) string {
	return strings.Join(strings.Fields(pdfexport.CleanText(raw)), " ")
}

func firstAnnotationSentence(raw string) string {
	clean := sanitizeAnnotationSeg(raw)
	if clean == "" {
		return ""
	}
	for _, seg := range strings.FieldsFunc(clean, func(r rune) bool {
		return r == '。' || r == '！' || r == '？' || r == ';' || r == '；'
	}) {
		if t := strings.TrimSpace(seg); t != "" {
			return t
		}
	}
	return clean
}

func truncateRunes(s string, maxChars int, ellipsis bool) string {
	rs := []rune(strings.ToValidUTF8(s, "\uFFFD"))
	if len(rs) <= maxChars {
		return string(rs)
	}
	if ellipsis && maxChars > 1 {
		return string(rs[:maxChars-1]) + "…"
	}
	return string(rs[:maxChars])
}

func formatScoreNum(v *float64, fallback string) string {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return fallback
	}
	if *v == math.Trunc(*v) {
		return fmt.Sprintf("%.0f", *v)
	}
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.2f", *v), "0"), ".")
}

func isUnlocatedMissedResult(r sqlcgen.ListQuestionResultsBySubmissionRow) bool {
	var pages []int
	_ = json.Unmarshal(r.Pages, &pages)
	aiEmpty := len(bytes.TrimSpace(r.AiMeta)) == 0 || bytes.Equal(bytes.TrimSpace(r.AiMeta), []byte("null"))
	return grader.IsUnlocatedOmission(aiEmpty, r.TeacherOverridden, r.AnchorY, r.Score, r.Verdict, pages, r.Comment)
}

func isSettledPDFResult(r sqlcgen.ListQuestionResultsBySubmissionRow) bool {
	if (r.Status != "" && r.Status != "ok") || r.Verdict == "review" || r.ReviewHold != nil || isPendingRecheckBytes(r.Recheck) || qno.IsPlaceholderQuestionNo(r.QuestionNo) {
		return false
	}
	if r.MaxScore > 0 && r.Score == nil {
		return false
	}
	return r.Verdict == "correct" || isWrongVerdict(r.Verdict)
}

func formatAnnotationText(r sqlcgen.ListQuestionResultsBySubmissionRow, mode string) string {
	return formatAnnotationTextWithTrust(r, mode, false)
}

func formatAnnotationTextWithTrust(r sqlcgen.ListQuestionResultsBySubmissionRow, mode string, suppressUnverifiedAI bool) string {
	qNo := firstNonEmpty(sanitizeAnnotationSeg(r.QuestionNo), strings.TrimSpace(r.QuestionNo))
	maxV := r.MaxScore
	if !isSettledPDFResult(r) {
		head := fmt.Sprintf("? %s：待核/%s", qNo, formatScoreNum(&maxV, "0"))
		return truncateRunes(head, 150, false)
	}
	sym := firstNonEmpty(verdictSymbol[r.Verdict], "?")
	head := fmt.Sprintf("%s %s：%s/%s", sym, qNo, formatScoreNum(r.Score, "待核"), formatScoreNum(&maxV, "0"))
	if mode == "compact" || r.Verdict == "correct" || suppressUnverifiedAI {
		return truncateRunes(head, 150, false)
	}
	var reason string
	if !r.StepScoresOverridden {
		var steps []struct {
			Step     string  `json:"step"`
			Score    float64 `json:"score"`
			MaxScore float64 `json:"maxScore"`
			Note     string  `json:"note"`
		}
		if json.Unmarshal(r.StepScores, &steps) == nil {
			for _, st := range steps {
				if st.Score < st.MaxScore {
					stepName := sanitizeAnnotationSeg(st.Step)
					note := firstAnnotationSentence(st.Note)
					if note != "" {
						reason = fmt.Sprintf("%s（%s）", stepName, note)
					} else {
						s1, s2 := st.Score, st.MaxScore
						reason = fmt.Sprintf("%s（%s/%s）", stepName, formatScoreNum(&s1, "0"), formatScoreNum(&s2, "0"))
					}
					break
				}
			}
		}
	}
	if reason == "" {
		reason = firstAnnotationSentence(r.Comment)
	}
	var parts []string
	if r.ErrorTag != nil && errorTagLabel[*r.ErrorTag] != "" {
		parts = append(parts, "["+errorTagLabel[*r.ErrorTag]+"]")
	}
	if reason != "" {
		parts = append(parts, reason)
	}
	if len(parts) > 0 {
		return truncateRunes(head+"｜"+strings.Join(parts, " "), 150, true)
	}
	return truncateRunes(head, 150, true)
}

type pdfSnapshot struct {
	sub     sqlcgen.LockSubmissionByIDRow
	results []sqlcgen.ListQuestionResultsBySubmissionRow
	trust   pdfTrustState
}

func encodePDFSnapshotBytes(results []sqlcgen.ListQuestionResultsBySubmissionRow, trustDigest string) []byte {
	return mustJSON(struct {
		TrustDigest string                                       `json:"trustDigest"`
		Results     []sqlcgen.ListQuestionResultsBySubmissionRow `json:"results"`
	}{
		TrustDigest: trustDigest,
		Results:     results,
	})
}

func (snap pdfSnapshot) snapshotBytes() []byte {
	return encodePDFSnapshotBytes(snap.results, snap.trust.digest)
}

func (s *Service) exportSubmissionPDF(ctx context.Context, subID, mode string) ([]byte, error) {
	if s.store == nil {
		return nil, errConflict("存储服务未配置")
	}
	return s.pdfFlights.do(ctx, subID+":"+mode, func(fCtx context.Context) ([]byte, error) {
		return s.exportSubmissionPDFOnce(fCtx, subID, mode)
	})
}

func (s *Service) loadPDFSnapshot(ctx context.Context, subID string) (pdfSnapshot, error) {
	return withTxRetry(ctx, func() (pdfSnapshot, error) {
		tx, bErr := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if bErr != nil {
			return pdfSnapshot{}, bErr
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)
		subRow, lErr := qtx.LockSubmissionByID(ctx, subID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				return pdfSnapshot{}, errNotFound("记录不存在")
			}
			return pdfSnapshot{}, lErr
		}
		if subRow.Status != "done" {
			return pdfSnapshot{}, errConflict("批改尚未完成")
		}
		resRows, qErr := qtx.ListQuestionResultsBySubmission(ctx, subID)
		if qErr != nil {
			return pdfSnapshot{}, qErr
		}
		trust, tErr := computePDFTrustStateTx(ctx, qtx, subRow.BatchID, resRows)
		if tErr != nil {
			return pdfSnapshot{}, tErr
		}
		if cErr := tx.Commit(ctx); cErr != nil {
			return pdfSnapshot{}, cErr
		}
		return pdfSnapshot{sub: subRow, results: resRows, trust: trust}, nil
	})
}

func (snap pdfSnapshot) cacheKey(mode string) (string, bool) {
	sub, results := snap.sub, snap.results
	cachedKey := deref(sub.ExportKey)
	if mode == "detailed" {
		cachedKey = deref(sub.ExportDetailedKey)
	}
	// A source-free historical archive with no result rows has no marks to regenerate.
	archiveOnly := len(results) == 0 && len(parseSourceAssets(sub.SourceFiles)) == 0
	wantPrefix := studentPDFCachePrefix(sub.ID, mode, snap.trust.digest)
	return cachedKey, cachedKey != "" && (archiveOnly || strings.HasPrefix(cachedKey, wantPrefix))
}

func (s *Service) checkCachedPDF(ctx context.Context, sub sqlcgen.LockSubmissionByIDRow, cachedKey, mode string, snapJSON []byte) error {
	stillOK, vErr := withTxRetry(ctx, func() (bool, error) {
		return s.verifySubmissionPDFSnapshot(ctx, sub, cachedKey, mode, snapJSON)
	})
	if vErr != nil {
		return vErr
	}
	if !stillOK {
		return errConflict("答卷已更新，请重新导出")
	}
	return nil
}

func (s *Service) exportSubmissionPDFOnce(ctx context.Context, subID, mode string) ([]byte, error) {
	snap, err := s.loadPDFSnapshot(ctx, subID)
	if err != nil {
		return nil, err
	}
	sub, results := snap.sub, snap.results
	snapJSON := snap.snapshotBytes()

	cachedKey, usable := snap.cacheKey(mode)
	if usable {
		cached, gErr := s.store.Get(ctx, cachedKey, maxPDFResponseBytes)
		if gErr == nil {
			if err := s.checkCachedPDF(ctx, sub, cachedKey, mode, snapJSON); err != nil {
				return nil, err
			}
			return cached, nil
		}
		if !errors.Is(gErr, storage.ErrNotFound) {
			return nil, gErr
		}
		// Cache file vanished on disk: re-check if a concurrent score edit invalidated the cache key!
		live, lErr := s.q.GetSubmissionByID(ctx, subID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				return nil, errNotFound("记录不存在")
			}
			return nil, lErr
		}
		liveCache := deref(live.ExportKey)
		if mode == "detailed" {
			liveCache = deref(live.ExportDetailedKey)
		}
		if live.Status != "done" || !live.UpdatedAt.Equal(sub.UpdatedAt) || liveCache != cachedKey {
			return nil, errConflict("答卷已更新，请重新导出")
		}
	}

	srcFiles, err := pdfexport.Sources(ctx, s.pool, sub.ID, sub.RenderedPageSetID, sub.SourceFiles)
	if err != nil {
		return nil, errConflict("答卷页序读取失败，请重新生成页图")
	}
	if len(srcFiles) == 0 {
		return nil, errConflict("答卷源文件为空")
	}
	var docs [][]byte
	var totalBytes int64
	var sheet pdfexport.Sheet
	for _, r := range results {
		settled := isSettledPDFResult(r)
		verdict := r.Verdict
		suppressAI := snap.trust.unverifiedByResult[r.ID]
		parts := []byte(sanitizePartResultsForStudent(r.PartResults, !suppressAI))
		if !settled {
			verdict = "review"
			parts = nil
		}
		sheet.Add(pdfexport.Result{
			Page: r.Page, Pages: r.Pages, AnchorY: r.AnchorY, Verdict: verdict,
			MaxScore: r.MaxScore, Parts: parts, Text: formatAnnotationTextWithTrust(r, mode, suppressAI),
		}, mode, isUnlocatedMissedResult(r))
	}
	offset := 0
	for _, file := range srcFiles {
		input, gErr := s.store.Get(ctx, file.Key, storage.DefaultMaxBytes)
		if gErr != nil {
			return nil, gErr
		}
		pages := 1
		switch {
		case len(srcFiles) == 1 && sub.PageCount > 0:
			pages = int(sub.PageCount)
		case file.Mime == "application/pdf":
			pages, err = s.pdfClient.pageCount(ctx, input, file.Mime)
			if err != nil {
				return nil, err
			}
		}
		marks := sheet.Marks(offset, pages)
		header := ""
		if offset == 0 {
			totText := formatScoreNum(sub.TotalScore, "待核")
			if sub.NeedsReviewCount > 0 || hasGradingAnomalies(sub.GradingAnomalies) {
				totText = "待核"
			}
			header = fmt.Sprintf("总分：%s/%s", totText, formatScoreNum(sub.MaxScore, "—"))
			header = sheet.Header(sub.MaxScore, header)
		}
		doc, aErr := s.pdfClient.annotate(ctx, input, file.Mime, marks, header)
		if aErr != nil {
			return nil, aErr
		}
		totalBytes += int64(len(doc))
		if totalBytes > maxPDFResponseBytes {
			return nil, errConflict("批注 PDF 超出大小限制")
		}
		docs = append(docs, doc)
		offset += pages
	}

	output := docs[0]
	if len(docs) > 1 {
		output, err = s.pdfClient.merge(ctx, docs)
		if err != nil {
			return nil, err
		}
	}
	newKey := studentPDFCachePrefix(subID, mode, snap.trust.digest) + uuid.NewString() + ".pdf"
	if err := s.store.Put(ctx, newKey, output); err != nil {
		return nil, err
	}
	outcome, err := withTxRetry(ctx, func() (string, error) {
		return s.commitSubmissionPDFCache(ctx, sub, cachedKey, newKey, mode, snapJSON)
	})
	if err != nil {
		_ = s.store.Delete(context.Background(), newKey)
		return nil, err
	}
	if outcome == "saved" && cachedKey != "" {
		_ = s.store.Delete(context.Background(), cachedKey)
	}
	if outcome != "saved" {
		_ = s.store.Delete(context.Background(), newKey)
	}
	if outcome == "stale" {
		return nil, errConflict("答卷已更新，请重新导出")
	}
	return output, nil
}

func (s *Service) verifySubmissionPDFSnapshot(ctx context.Context, sub sqlcgen.LockSubmissionByIDRow, cachedKey, mode string, snapJSON []byte) (bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)
	live, err := qtx.LockSubmissionByID(ctx, sub.ID)
	if err != nil || live.Status != "done" || !live.UpdatedAt.Equal(sub.UpdatedAt) {
		return false, ignoreNotFound(err)
	}
	liveCache := deref(live.ExportKey)
	if mode == "detailed" {
		liveCache = deref(live.ExportDetailedKey)
	}
	if liveCache != cachedKey {
		return false, nil
	}
	cur, err := qtx.ListQuestionResultsBySubmission(ctx, sub.ID)
	if err != nil {
		return false, err
	}
	trust, err := computePDFTrustStateTx(ctx, qtx, live.BatchID, cur)
	if err != nil {
		return false, err
	}
	return bytes.Equal(encodePDFSnapshotBytes(cur, trust.digest), snapJSON), nil
}

func (s *Service) commitSubmissionPDFCache(ctx context.Context, sub sqlcgen.LockSubmissionByIDRow, oldKey, newKey, mode string, snapJSON []byte) (string, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)
	live, err := qtx.LockSubmissionByID(ctx, sub.ID)
	if err != nil || live.Status != "done" || !live.UpdatedAt.Equal(sub.UpdatedAt) {
		return "stale", ignoreNotFound(err)
	}
	cur, err := qtx.ListQuestionResultsBySubmission(ctx, sub.ID)
	if err != nil {
		return "", err
	}
	trust, err := computePDFTrustStateTx(ctx, qtx, live.BatchID, cur)
	if err != nil {
		return "", err
	}
	if !bytes.Equal(encodePDFSnapshotBytes(cur, trust.digest), snapJSON) {
		return "stale", nil
	}
	liveOld := deref(live.ExportKey)
	if mode == "detailed" {
		liveOld = deref(live.ExportDetailedKey)
	}
	if liveOld != oldKey {
		return "concurrent_same_version", nil
	}
	if mode == "detailed" {
		err = qtx.UpdateSubmissionExportDetailedKey(ctx, sqlcgen.UpdateSubmissionExportDetailedKeyParams{ID: sub.ID, ExportDetailedKey: &newKey})
	} else {
		err = qtx.UpdateSubmissionExportKey(ctx, sqlcgen.UpdateSubmissionExportKeyParams{ID: sub.ID, ExportKey: &newKey})
	}
	if err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return "saved", nil
}
