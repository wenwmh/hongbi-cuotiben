package grading

import (
	"context"
	"net/http"
	"sort"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func (s *Service) handleDeleteBatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	type delOutcome struct {
		batch          sqlcgen.Batch
		subs           []sqlcgen.Submission
		extraFiles     []SourceAsset
		sliceKeys      []string
		pageKeys       []string
		retiredFigures []string
		retiredCorrs   []string
		resultIDs      []string
	}
	res, err := withTransientRetry(r.Context(), func() (delOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return delOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Global lock order: batches -> papers -> questions(asc) -> assignments(asc) -> submissions(asc)
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return delOutcome{}, errNotFound("记录不存在")
			}
			return delOutcome{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return delOutcome{}, err
		}
		oldAutoDraftID := liveBatch.PaperID
		shouldCleanupDraft := false
		if oldAutoDraftID != nil {
			oldPaper, pErr := qtx.LockPaperByID(r.Context(), *oldAutoDraftID)
			if pErr == nil && isAutoDraftPaper(&oldPaper) {
				shouldCleanupDraft = true
				items, _ := qtx.ListPaperItemsByPaperID(r.Context(), *oldAutoDraftID)
				pqs, _ := qtx.ListPaperQuestionsByPaperID(r.Context(), *oldAutoDraftID)
				qSet := make(map[string]bool)
				for _, it := range items {
					if it.QuestionID != "" {
						qSet[it.QuestionID] = true
					}
				}
				for _, pq := range pqs {
					if pq.QuestionID != "" {
						qSet[pq.QuestionID] = true
					}
				}
				if len(qSet) > 0 {
					qids := make([]string, 0, len(qSet))
					for qid := range qSet {
						qids = append(qids, qid)
					}
					sort.Strings(qids)
					_, _ = qtx.LockQuestionsByIDs(r.Context(), qids)
				}
			}
		}
		lockedAsgns, err := qtx.LockAssignmentsByBatchID(r.Context(), liveBatch.ID)
		if err != nil {
			return delOutcome{}, err
		}
		lockedSubs, err := qtx.LockSubmissionsByBatchID(r.Context(), liveBatch.ID)
		if err != nil {
			return delOutcome{}, err
		}
		if isSolveLeaseActive(liveBatch.DraftStandard, s.now()) {
			return delOutcome{}, errConflict("正在生成批次草稿标准，请等待完成后再删除")
		}
		for _, asgn := range lockedAsgns {
			if asgn.Status == "open" {
				return delOutcome{}, errConflict("该批次关联的在线作业正在收卷中，请先关闭作业后再删除")
			}
		}
		subIDs := make([]string, 0, len(lockedSubs))
		subByID := make(map[string]sqlcgen.Submission, len(lockedSubs))
		for _, sub := range lockedSubs {
			if sub.Status == "grading" || sub.Status == "queued" {
				return delOutcome{}, errConflict("该批次仍有排队或正在批改的答卷，请等待批改完成后再删除")
			}
			subIDs = append(subIDs, sub.ID)
			subByID[sub.ID] = sub
		}
		var allResults []sqlcgen.QuestionResult
		if len(subIDs) > 0 {
			allResults, err = qtx.ListQuestionResultsBySubmissionIDs(r.Context(), subIDs)
			if err != nil {
				return delOutcome{}, err
			}
		}
		var sliceKeys, resultIDs []string
		for _, qr := range allResults {
			if qr.Status == "regrading" {
				return delOutcome{}, errConflict("请等待单题重批完成")
			}
			resultIDs = append(resultIDs, qr.ID)
			if qr.AnswerSliceKey != nil && *qr.AnswerSliceKey != "" {
				sliceKeys = append(sliceKeys, *qr.AnswerSliceKey)
			}
		}
		var extraFiles []SourceAsset
		for _, asgn := range lockedAsgns {
			extraFiles = append(extraFiles, parseSourceAssets(asgn.Attachments)...)
			asList, err := qtx.ListAssignmentSubmissionsByAssignmentID(r.Context(), asgn.ID)
			if err != nil {
				return delOutcome{}, err
			}
			for _, as := range asList {
				if as.State == "submitted" {
					return delOutcome{}, errConflict("该批次关联的在线作业仍有待批改的学生提交，请先处理后再删除")
				}
				if as.State == "grading" {
					linked, ok := subByID[derefStr(as.SubmissionID)]
					if !ok || linked.Status == "queued" || linked.Status == "grading" {
						return delOutcome{}, errConflict("该批次关联的在线作业仍有正在批改的答卷，请等待批改完成后再删除")
					}
				}
				extraFiles = append(extraFiles, parseSourceAssets(as.Files)...)
			}
		}
		var retiredFigs, retiredCorrs []string
		if len(resultIDs) > 0 {
			sortedResIDs := append([]string(nil), resultIDs...)
			sort.Strings(sortedResIDs)
			lockedResults, lErr := qtx.LockQuestionResultsByIDs(r.Context(), sortedResIDs)
			if lErr != nil {
				return delOutcome{}, lErr
			}
			for _, qr := range lockedResults {
				if qr.Status == "regrading" {
					return delOutcome{}, errConflict("请等待单题重批完成")
				}
			}
			if err := revokeTeacherAndStudentMistakesForSubResultsTx(
				r.Context(), tx, qtx, liveBatch.OwnerID, lockedSubs, lockedResults,
				true, s.now(), &retiredFigs, &retiredCorrs,
			); err != nil {
				return delOutcome{}, err
			}
		}
		pageKeys, err := assets.RetireSubmissionPages(r.Context(), tx, subIDs)
		if err != nil {
			return delOutcome{}, err
		}
		if err := qtx.DeleteBatchByID(r.Context(), liveBatch.ID); err != nil {
			return delOutcome{}, err
		}
		if shouldCleanupDraft {
			if err := cleanupOrphanedAutoDraftPaperTx(r.Context(), qtx, oldAutoDraftID, liveBatch.ID, s.now(), &retiredFigs); err != nil {
				return delOutcome{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return delOutcome{}, err
		}
		return delOutcome{
			batch: liveBatch, subs: lockedSubs, extraFiles: extraFiles,
			sliceKeys: sliceKeys, pageKeys: pageKeys,
			retiredFigures: retiredFigs, retiredCorrs: retiredCorrs, resultIDs: resultIDs,
		}, nil
	})
	if err != nil {
		return err
	}

	bg := context.Background()
	var relUndo releasedUndoAssets
	for _, rid := range res.resultIDs {
		mergeReleased(&relUndo, s.undo.InvalidateResult(rid))
	}
	s.removeAssets(bg, parseSourceAssets(res.batch.ReferenceFiles))
	subKeys := make(map[string]bool)
	for _, sub := range res.subs {
		for _, f := range parseSourceAssets(sub.SourceFiles) {
			subKeys[f.Key] = true
		}
	}
	seenExtra := make(map[string]bool)
	for _, f := range res.extraFiles {
		if !subKeys[f.Key] && !seenExtra[f.Key] {
			seenExtra[f.Key] = true
			s.deleteStorageKeys(bg, &f.Key)
		}
	}
	for _, k := range res.sliceKeys {
		kk := k
		s.deleteStorageKeys(bg, &kk)
	}
	for _, sub := range res.subs {
		s.removeAssets(bg, parseSourceAssets(sub.SourceFiles))
		s.deleteStorageKeys(bg, sub.ExportKey, sub.ExportDetailedKey)
	}
	s.deletePageKeys(bg, res.subs, res.pageKeys)
	allFigs := append(res.retiredFigures, relUndo.Figures...)
	allCorrs := append(res.retiredCorrs, relUndo.Corrections...)
	s.cleanupRetiredAssets(bg, allFigs, allCorrs, relUndo.Slices, []string{res.batch.OwnerID})
	w.WriteHeader(http.StatusNoContent)
	return nil
}
