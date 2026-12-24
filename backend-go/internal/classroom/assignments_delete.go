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

type deleteAssignmentOutcome struct {
	batch          sqlcgen.LockBatchByIDRow
	asgn           sqlcgen.Assignment
	allAs          []sqlcgen.AssignmentSubmission
	lockedSubs     []sqlcgen.LockSubmissionByIDRow
	batchResults   []sqlcgen.ListQuestionResultsBySubmissionsRow
	retiredFigKeys []string
}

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

	out, err := withTxRetry(r.Context(), func() (deleteAssignmentOutcome, error) {
		return s.deleteAssignmentInTx(r.Context(), actor, asgn)
	})
	if err != nil {
		return err
	}

	var deletedResultIDs []string
	for _, qr := range out.batchResults {
		deletedResultIDs = append(deletedResultIDs, qr.ID)
	}
	s.notifyInvalidateUndo(deletedResultIDs)
	s.cleanupDeletedAssignmentStorage(out.batch, out.asgn, out.allAs, out.lockedSubs, out.batchResults, out.retiredFigKeys)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) deleteAssignmentInTx(ctx context.Context, actor Actor, asgn sqlcgen.Assignment) (deleteAssignmentOutcome, error) {
	var res deleteAssignmentOutcome
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return res, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	liveBatch, err := qtx.LockBatchByID(ctx, asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return res, errNotFound("记录不存在")
		}
		return res, err
	}

	var autoDraftPaperID string
	var oldPQs []sqlcgen.ListPaperQuestionsLiteByPaperRow
	var usageDec map[string]int32
	if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
		lp, pErr := qtx.LockPaperByID(ctx, *liveBatch.PaperID)
		if pErr != nil && !db.IsNotFound(pErr) {
			return res, pErr
		}
		if pErr == nil && isAutoDraftPaper(lp.SourceKind, lp.SourceFiles) {
			autoDraftPaperID = lp.ID
			itemQIDs, iErr := qtx.ListPaperItemQuestionIDs(ctx, lp.ID)
			if iErr != nil {
				return res, iErr
			}
			oldPQs, err = qtx.ListPaperQuestionsLiteByPaper(ctx, lp.ID)
			if err != nil {
				return res, err
			}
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
				if _, lErr := qtx.LockQuestionByID(ctx, qid); lErr != nil && !db.IsNotFound(lErr) {
					return res, lErr
				}
			}
		}
	}

	liveAsgn, err := qtx.LockAssignmentByID(ctx, asgn.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return res, errNotFound("记录不存在")
		}
		return res, err
	}
	if err := checkOwner(actor, liveAsgn.OwnerID); err != nil {
		return res, err
	}

	rawSubs, err := qtx.ListSubmissionsByBatch(ctx, liveBatch.ID)
	if err != nil {
		return res, err
	}
	var lockedSubs []sqlcgen.LockSubmissionByIDRow
	var subIDs []string
	for _, sub := range rawSubs {
		ls, lErr := qtx.LockSubmissionByID(ctx, sub.ID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return res, lErr
		}
		lockedSubs = append(lockedSubs, ls)
		subIDs = append(subIDs, ls.ID)
	}

	if isSolveLeaseActive(liveBatch.DraftStandard, s.now()) {
		return res, errConflict("正在生成批次草稿标准，请等待完成后再删除")
	}
	for _, sub := range lockedSubs {
		if sub.Status == "grading" || sub.Status == "queued" {
			return res, errConflict("请等待批改完成")
		}
	}
	var batchResults []sqlcgen.ListQuestionResultsBySubmissionsRow
	if len(subIDs) > 0 {
		batchResults, err = qtx.ListQuestionResultsBySubmissions(ctx, subIDs)
		if err != nil {
			return res, err
		}
		for _, qr := range batchResults {
			if qr.Status == "regrading" {
				return res, errConflict("请等待单题重批完成")
			}
		}
	}

	allAs, err := qtx.ListAssignmentSubmissionsByAssignment(ctx, liveAsgn.ID)
	if err != nil {
		return res, err
	}
	if len(subIDs) > 0 {
		if err := qtx.DeleteSubmissionDocumentPages(ctx, subIDs); err != nil {
			return res, err
		}
	}
	if err := qtx.DeleteBatchByID(ctx, liveBatch.ID); err != nil {
		return res, err
	}

	var retiredFigKeys []string
	if autoDraftPaperID != "" {
		pid := autoDraftPaperID
		otherCnt, cErr := qtx.CountOtherBatchesUsingPaper(ctx, sqlcgen.CountOtherBatchesUsingPaperParams{
			PaperID: &pid, ID: liveBatch.ID,
		})
		if cErr != nil {
			return res, cErr
		}
		if otherCnt == 0 {
			for _, pq := range oldPQs {
				retiredFigKeys = append(retiredFigKeys, collectFigureKeys(pq.FigureImageKey, pq.StructuredOptions, pq.Parts)...)
			}
			if err := qtx.DeletePaperByID(ctx, autoDraftPaperID); err != nil {
				return res, err
			}
			stamp := s.now()
			var qids []string
			for qid := range usageDec {
				qids = append(qids, qid)
			}
			for _, qid := range uniqueStrings(qids) {
				lq, lErr := qtx.LockQuestionByID(ctx, qid)
				if lErr != nil {
					if db.IsNotFound(lErr) {
						continue
					}
					return res, lErr
				}
				refs, rErr := qtx.CountQuestionAllRefs(ctx, qid)
				if rErr != nil {
					return res, rErr
				}
				if lq.PoolStatus == "incomplete" && refs == 0 {
					retiredFigKeys = append(retiredFigKeys, collectFigureKeys(lq.FigureImageKey, lq.StructuredOptions, lq.Parts)...)
					if err := qtx.DeleteQuestionByID(ctx, qid); err != nil {
						return res, err
					}
					continue
				}
				nextCnt := max(int32(0), lq.UsageCount-usageDec[qid])
				if nextCnt != lq.UsageCount {
					if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
						ID: qid, UsageCount: nextCnt, UpdatedAt: stamp,
					}); err != nil {
						return res, err
					}
				}
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return res, err
	}
	return deleteAssignmentOutcome{
		batch: liveBatch, asgn: liveAsgn, allAs: allAs,
		lockedSubs: lockedSubs, batchResults: batchResults, retiredFigKeys: retiredFigKeys,
	}, nil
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
