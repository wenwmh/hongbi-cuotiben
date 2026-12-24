package classroom

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

// handleDeleteAssignment enforces global lock order:
// batches(2) -> papers(3) -> questions(4, COLLATE "C" ASC) -> assignments(6) -> submissions(7, COLLATE "C" ASC).
func (s *Service) handleDeleteAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.readOwnedAssignment(r.Context(), actor, aid)
	if err != nil {
		return err
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	liveBatch, err := qtx.LockBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}

	var autoDraftPaperID string
	var oldPQs []sqlcgen.ListPaperQuestionsLiteByPaperRow
	var usageDec map[string]int32
	if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
		lp, pErr := qtx.LockPaperByID(r.Context(), *liveBatch.PaperID)
		if pErr == nil && isAutoDraftPaper(lp.SourceKind, lp.SourceFiles) {
			autoDraftPaperID = lp.ID
			itemQIDs, _ := qtx.ListPaperItemQuestionIDs(r.Context(), lp.ID)
			oldPQs, _ = qtx.ListPaperQuestionsLiteByPaper(r.Context(), lp.ID)
			usageDec = make(map[string]int32)
			var qids []string
			if len(itemQIDs) > 0 {
				for _, qid := range itemQIDs {
					usageDec[qid]++
					qids = append(qids, qid)
				}
			} else {
				for _, pq := range oldPQs {
					if pq.QuestionID != nil && *pq.QuestionID != "" {
						usageDec[*pq.QuestionID]++
						qids = append(qids, *pq.QuestionID)
					}
				}
			}
			for _, qid := range uniqueStrings(qids) {
				_, _ = qtx.LockQuestionByID(r.Context(), qid)
			}
		}
	}

	liveAsgn, err := qtx.LockAssignmentByID(r.Context(), asgn.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, liveAsgn.OwnerID); err != nil {
		return err
	}

	rawSubs, err := qtx.ListSubmissionsByBatch(r.Context(), liveBatch.ID)
	if err != nil {
		return err
	}
	var lockedSubs []sqlcgen.LockSubmissionByIDRow
	var subIDs []string
	for _, sub := range rawSubs {
		ls, lErr := qtx.LockSubmissionByID(r.Context(), sub.ID)
		if lErr == nil {
			lockedSubs = append(lockedSubs, ls)
			subIDs = append(subIDs, ls.ID)
		}
	}

	if isSolveLeaseActive(liveBatch.DraftStandard, s.now()) {
		return errConflict("正在生成批次草稿标准，请等待完成后再删除")
	}
	for _, sub := range lockedSubs {
		if sub.Status == "grading" || sub.Status == "queued" {
			return errConflict("请等待批改完成")
		}
	}
	var batchResults []sqlcgen.ListQuestionResultsBySubmissionsRow
	if len(subIDs) > 0 {
		batchResults, err = qtx.ListQuestionResultsBySubmissions(r.Context(), subIDs)
		if err != nil {
			return err
		}
		for _, qr := range batchResults {
			if qr.Status == "regrading" {
				return errConflict("请等待单题重批完成")
			}
		}
	}

	allAs, err := qtx.ListAssignmentSubmissionsByAssignment(r.Context(), liveAsgn.ID)
	if err != nil {
		return err
	}
	if len(subIDs) > 0 {
		_ = qtx.DeleteSubmissionDocumentPages(r.Context(), subIDs)
	}
	if err := qtx.DeleteBatchByID(r.Context(), liveBatch.ID); err != nil {
		return err
	}

	var retiredFigKeys []string
	if autoDraftPaperID != "" {
		pid := autoDraftPaperID
		otherCnt, _ := qtx.CountOtherBatchesUsingPaper(r.Context(), sqlcgen.CountOtherBatchesUsingPaperParams{
			PaperID: &pid, ID: liveBatch.ID,
		})
		if otherCnt == 0 {
			for _, pq := range oldPQs {
				retiredFigKeys = append(retiredFigKeys, collectFigureKeys(pq.FigureImageKey, pq.StructuredOptions, pq.Parts)...)
			}
			_ = qtx.DeletePaperByID(r.Context(), autoDraftPaperID)
			stamp := s.now()
			var qids []string
			for qid := range usageDec {
				qids = append(qids, qid)
			}
			for _, qid := range uniqueStrings(qids) {
				lq, lErr := qtx.LockQuestionByID(r.Context(), qid)
				if lErr != nil {
					continue
				}
				refs, _ := qtx.CountQuestionAllRefs(r.Context(), qid)
				if lq.PoolStatus == "incomplete" && refs == 0 {
					retiredFigKeys = append(retiredFigKeys, collectFigureKeys(lq.FigureImageKey, lq.StructuredOptions, lq.Parts)...)
					_ = qtx.DeleteQuestionByID(r.Context(), qid)
					continue
				}
				nextCnt := max(int32(0), lq.UsageCount-usageDec[qid])
				if nextCnt != lq.UsageCount {
					_ = qtx.UpdateQuestionUsageCount(r.Context(), sqlcgen.UpdateQuestionUsageCountParams{
						ID: qid, UsageCount: nextCnt, UpdatedAt: stamp,
					})
				}
			}
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}

	s.cleanupDeletedAssignmentStorage(liveBatch, liveAsgn, allAs, lockedSubs, batchResults, retiredFigKeys)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func collectFigureKeys(figKey *string, structOpts, parts []byte) []string {
	var keys []string
	if figKey != nil && *figKey != "" {
		keys = append(keys, *figKey)
	}
	var opts []struct {
		FigureImageKey *string `json:"figureImageKey"`
	}
	if json.Unmarshal(structOpts, &opts) == nil {
		for _, o := range opts {
			if o.FigureImageKey != nil && *o.FigureImageKey != "" {
				keys = append(keys, *o.FigureImageKey)
			}
		}
	}
	var ps []struct {
		FigureImageKey    *string `json:"figureImageKey"`
		StructuredOptions []struct {
			FigureImageKey *string `json:"figureImageKey"`
		} `json:"structuredOptions"`
	}
	if json.Unmarshal(parts, &ps) == nil {
		for _, p := range ps {
			if p.FigureImageKey != nil && *p.FigureImageKey != "" {
				keys = append(keys, *p.FigureImageKey)
			}
			for _, o := range p.StructuredOptions {
				if o.FigureImageKey != nil && *o.FigureImageKey != "" {
					keys = append(keys, *o.FigureImageKey)
				}
			}
		}
	}
	return keys
}

func (s *Service) cleanupDeletedAssignmentStorage(
	batch sqlcgen.LockBatchByIDRow,
	asgn sqlcgen.Assignment,
	allAs []sqlcgen.AssignmentSubmission,
	subs []sqlcgen.LockSubmissionByIDRow,
	qrs []sqlcgen.ListQuestionResultsBySubmissionsRow,
	retiredFigKeys []string,
) {
	if s.store == nil {
		return
	}
	ctx := context.Background()
	keys := make(map[string]struct{})
	add := func(k string) {
		if k != "" {
			keys[k] = struct{}{}
		}
	}
	for _, qr := range qrs {
		add(deref(qr.AnswerSliceKey))
	}
	for _, f := range parseSourceAssets(asgn.Attachments) {
		add(f.Key)
	}
	for _, f := range parseSourceAssets(batch.ReferenceFiles) {
		add(f.Key)
	}
	for _, as := range allAs {
		for _, f := range parseSourceAssets(as.Files) {
			add(f.Key)
		}
	}
	for _, sub := range subs {
		for _, f := range parseSourceAssets(sub.SourceFiles) {
			add(f.Key)
		}
		add(deref(sub.ExportKey))
		add(deref(sub.ExportDetailedKey))
		setID := firstNonEmpty(deref(sub.RenderedPageSetID), sub.ID)
		for pg := int32(1); pg <= sub.PageCount; pg++ {
			add(fmt.Sprintf("pages/submission/%s/p-%d-preview.jpg", setID, pg))
			add(fmt.Sprintf("pages/submission/%s/p-%d-full.jpg", setID, pg))
		}
	}
	for k := range keys {
		_ = s.store.Delete(ctx, k)
	}
	s.cleanupRetiredFigureKeys(ctx, retiredFigKeys)
}
