package grading

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func canRegradeTx(ctx context.Context, q *sqlcgen.Queries, paperID *string, results []sqlcgen.QuestionResult) (bool, error) {
	rows, err := withHistoricalIDsTx(ctx, q, results)
	if err != nil {
		return false, err
	}
	hasAnyQID := false
	for _, r := range rows {
		if r.QuestionID != nil && *r.QuestionID != "" {
			hasAnyQID = true
			break
		}
	}
	if !hasAnyQID {
		return true, nil
	}
	if paperID == nil || *paperID == "" {
		return false, nil
	}
	slots, err := q.ListPaperQuestionsByPaperID(ctx, *paperID)
	if err != nil {
		return false, err
	}
	byNo := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(slots))
	for _, sl := range slots {
		byNo[normalizeQuestionNo(sl.No)] = sl
	}
	for _, r := range rows {
		if r.QuestionID == nil || *r.QuestionID == "" {
			continue
		}
		sl, ok := byNo[normalizeQuestionNo(r.QuestionNo)]
		if !ok || sl.QuestionID != *r.QuestionID {
			return false, nil
		}
		slotID := r.PaperQuestionID
		if slotID == nil {
			slotID = r.PaperItemID
		}
		if slotID != nil && *slotID != "" && sl.ID != *slotID {
			return false, nil
		}
	}
	return true, nil
}

func collectFigureKeysFromJSON(figKey *string, structOpts, parts []byte) []string {
	var out []string
	if figKey != nil && *figKey != "" {
		out = append(out, *figKey)
	}
	var opts []struct {
		FigureImageKey *string `json:"figureImageKey"`
	}
	if !isNullJSON(structOpts) && json.Unmarshal(structOpts, &opts) == nil {
		for _, o := range opts {
			if o.FigureImageKey != nil && *o.FigureImageKey != "" {
				out = append(out, *o.FigureImageKey)
			}
		}
	}
	var ps []struct {
		FigureImageKey    *string `json:"figureImageKey"`
		StructuredOptions []struct {
			FigureImageKey *string `json:"figureImageKey"`
		} `json:"structuredOptions"`
	}
	if !isNullJSON(parts) && json.Unmarshal(parts, &ps) == nil {
		for _, p := range ps {
			if p.FigureImageKey != nil && *p.FigureImageKey != "" {
				out = append(out, *p.FigureImageKey)
			}
			for _, o := range p.StructuredOptions {
				if o.FigureImageKey != nil && *o.FigureImageKey != "" {
					out = append(out, *o.FigureImageKey)
				}
			}
		}
	}
	return out
}

func cleanupOrphanedAutoDraftPaperTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	oldPaperID *string,
	excludingBatchID string,
	stamp time.Time,
	retiredFigures *[]string,
) error {
	if oldPaperID == nil || *oldPaperID == "" {
		return nil
	}
	oldPaper, err := q.LockPaperByID(ctx, *oldPaperID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	if !isAutoDraftPaper(&oldPaper) {
		return nil
	}
	otherBatches, err := q.ListBatchesByPaperID(ctx, oldPaperID)
	if err != nil {
		return err
	}
	for _, ob := range otherBatches {
		if ob.ID != excludingBatchID {
			return nil
		}
	}
	oldItems, err := q.ListPaperItemsByPaperID(ctx, *oldPaperID)
	if err != nil {
		return err
	}
	oldPQs, err := q.ListPaperQuestionsByPaperID(ctx, *oldPaperID)
	if err != nil {
		return err
	}
	usageDec := make(map[string]int32)
	for _, pq := range oldPQs {
		if retiredFigures != nil {
			*retiredFigures = append(*retiredFigures, collectFigureKeysFromJSON(pq.FigureImageKey, pq.StructuredOptions, pq.Parts)...)
		}
		if len(oldItems) == 0 && pq.QuestionID != "" {
			usageDec[pq.QuestionID]++
		}
	}
	for _, it := range oldItems {
		if it.QuestionID != "" {
			usageDec[it.QuestionID]++
		}
	}
	qids := make([]string, 0, len(usageDec))
	for qid := range usageDec {
		qids = append(qids, qid)
	}
	sort.Strings(qids)
	var lockedQs []sqlcgen.LockQuestionsByIDsRow
	if len(qids) > 0 {
		lockedQs, err = q.LockQuestionsByIDs(ctx, qids)
		if err != nil {
			return err
		}
	}
	if err := q.DeletePaperByID(ctx, *oldPaperID); err != nil {
		return err
	}
	if len(lockedQs) == 0 {
		return nil
	}
	for _, lq := range lockedQs {
		nextCnt := lq.UsageCount - usageDec[lq.ID]
		if nextCnt < 0 {
			nextCnt = 0
		}
		if lq.PoolStatus == "incomplete" {
			c1, err := q.CountPaperItemsByQuestionID(ctx, lq.ID)
			if err != nil {
				return err
			}
			c2, err := q.CountQuestionResultsByQuestionID(ctx, &lq.ID)
			if err != nil {
				return err
			}
			c3, err := q.CountMistakesByQuestionID(ctx, &lq.ID)
			if err != nil {
				return err
			}
			if c1 == 0 && c2 == 0 && c3 == 0 {
				if retiredFigures != nil {
					*retiredFigures = append(*retiredFigures, collectFigureKeysFromJSON(lq.FigureImageKey, lq.StructuredOptions, lq.Parts)...)
				}
				if err := q.DeleteQuestionByID(ctx, lq.ID); err != nil {
					return err
				}
				continue
			}
		}
		if nextCnt != lq.UsageCount {
			if err := q.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: lq.ID, UsageCount: nextCnt, UpdatedAt: stamp,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) cleanupRetiredAssets(ctx context.Context, figures, corrections []string, slices []releasedSliceEntry, _ []string) {
	if s.store == nil {
		return
	}
	retFigs, retCorrs, retSlices := s.undo.RetainedKeys()
	seenFig := make(map[string]bool)
	for _, k := range figures {
		if k == "" || seenFig[k] || retFigs[k] {
			continue
		}
		seenFig[k] = true
		if ref, err := s.q.IsFigureKeyReferenced(ctx, k); err == nil && !ref {
			_ = s.store.Delete(ctx, k)
		}
	}
	if len(corrections) > 0 {
		seenCorr := make(map[string]bool)
		for _, k := range corrections {
			if k == "" || seenCorr[k] || retCorrs[k] {
				continue
			}
			seenCorr[k] = true
			if ref, err := s.q.IsCorrectionImageKeyReferenced(ctx, k); err == nil && !ref {
				_ = s.store.Delete(ctx, k)
			}
		}
	}
	seenSlice := make(map[string]bool)
	for _, entry := range slices {
		if entry.Key == "" || seenSlice[entry.Key] || retSlices[entry.Key] {
			continue
		}
		seenSlice[entry.Key] = true
		if exists, err := s.q.ExistsQuestionResultBySliceKey(ctx, &entry.Key); err == nil && !exists {
			_ = s.store.Delete(ctx, entry.Key)
		}
	}
}

func (s *Service) deleteStorageKeys(ctx context.Context, keys ...*string) {
	if s.store == nil {
		return
	}
	for _, k := range keys {
		if k != nil && *k != "" {
			_ = s.store.Delete(ctx, *k)
		}
	}
}

func (s *Service) removeAssets(ctx context.Context, files []SourceAsset) {
	if s.store == nil {
		return
	}
	for _, f := range files {
		if f.Key != "" {
			_ = s.store.Delete(ctx, f.Key)
		}
	}
}

// Batch deletion leaves document_pages (polymorphic owner, no FK) for this cleanup.
func (s *Service) removeSubmissionPages(ctx context.Context, sub sqlcgen.Submission) {
	keys, err := assets.RetireSubmissionPages(ctx, s.pool, []string{sub.ID})
	if err != nil {
		s.logger.Error("retire submission pages", "submission", sub.ID, "err", err)
	}
	s.deletePageKeys(ctx, sub, keys)
}

func (s *Service) deletePageKeys(ctx context.Context, sub sqlcgen.Submission, recorded []string) {
	if s.store == nil {
		return
	}
	keys := append(recorded, assets.SubmissionPageKeys(submissionPageSet(sub), int(sub.PageCount))...)
	seen := make(map[string]bool)
	for _, key := range keys {
		if !seen[key] {
			seen[key] = true
			if err := s.store.Delete(ctx, key); err != nil {
				s.logger.Warn("delete submission page", "submission", sub.ID, "err", err)
			}
		}
	}
}
