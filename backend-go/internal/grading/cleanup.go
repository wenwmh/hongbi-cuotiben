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
	byID := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(slots))
	byNo := make(map[string][]sqlcgen.ListPaperQuestionsByPaperIDRow, len(slots))
	for _, sl := range slots {
		byID[sl.ID] = sl
		nk := normalizeQuestionNo(sl.No)
		byNo[nk] = append(byNo[nk], sl)
	}
	for _, r := range rows {
		if r.QuestionID == nil || *r.QuestionID == "" {
			continue
		}
		slotID := r.PaperItemID
		if slotID == nil || *slotID == "" {
			slotID = r.PaperQuestionID
		}
		if slotID != nil && *slotID != "" {
			sl, ok := byID[*slotID]
			if !ok || sl.QuestionID != *r.QuestionID {
				return false, nil
			}
			continue
		}
		cands := byNo[normalizeQuestionNo(r.QuestionNo)]
		if len(cands) != 1 || cands[0].QuestionID != *r.QuestionID {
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

// RetainedAssetKeys includes assets temporarily kept alive only by undo.
func (s *Service) RetainedAssetKeys() map[string]bool {
	figures, corrections, slices := s.undo.RetainedKeys()
	for key := range corrections {
		figures[key] = true
	}
	for key := range slices {
		figures[key] = true
	}
	return figures
}

func (s *Service) cleanupRetiredAssets(ctx context.Context, figures, corrections []string, slices []releasedSliceEntry, _ []string) {
	keys := append([]string{}, figures...)
	keys = append(keys, corrections...)
	for _, entry := range slices {
		keys = append(keys, entry.Key)
	}
	s.deleteUnreferenced(ctx, keys)
}

func (s *Service) deleteUnreferenced(ctx context.Context, keys []string) {
	if s.store == nil || len(keys) == 0 {
		return
	}
	retained := s.RetainedAssetKeys()
	candidates := make([]string, 0, len(keys))
	for _, key := range keys {
		if key != "" && !retained[key] {
			candidates = append(candidates, key)
		}
	}
	if err := db.DeleteOrphans(ctx, s.pool, s.store, candidates); err != nil {
		s.logger.Warn("defer asset cleanup", "err", err)
	}
}

func (s *Service) deleteStorageKeys(ctx context.Context, keys ...*string) {
	var candidates []string
	for _, key := range keys {
		if key != nil {
			candidates = append(candidates, *key)
		}
	}
	s.deleteUnreferenced(ctx, candidates)
}

func (s *Service) removeAssets(ctx context.Context, files []SourceAsset) {
	keys := make([]string, 0, len(files))
	for _, f := range files {
		keys = append(keys, f.Key)
	}
	s.deleteUnreferenced(ctx, keys)
}

func (s *Service) deletePageKeys(ctx context.Context, subs []sqlcgen.Submission, keys []string) {
	for _, sub := range subs {
		keys = append(keys, assets.SubmissionPageKeys(submissionPageSet(sub), int(sub.PageCount))...)
	}
	s.deleteUnreferenced(ctx, keys)
}
