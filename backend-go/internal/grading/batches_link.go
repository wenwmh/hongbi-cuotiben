package grading

import (
	"context"
	"math"
	"net/http"
	"sort"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type linkPaperReq struct {
	PaperID string `json:"paperId"`
}

func (s *Service) handleLinkPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req linkPaperReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	paperID, err := validateID(req.PaperID)
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	p, err := s.q.GetPaperByID(r.Context(), paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if b.OwnerID != p.OwnerID {
		return errForbidden("没有权限")
	}

	type linkRes struct {
		batch          sqlcgen.Batch
		matched        int
		retiredFigs    []string
		retiredCorrs   []string
		oldExportKeys  []string
		resetResultIDs []string
	}
	out, err := withTransientRetry(r.Context(), func() (linkRes, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return linkRes{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Global lock order: batches -> papers(asc) -> questions(asc) -> submissions(asc) -> users(asc) -> mistakes(asc)
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return linkRes{}, errNotFound("无法关联试卷")
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return linkRes{}, err
		}
		if live.Published {
			return linkRes{}, errConflict("当前批次已发布成绩，请先撤回成绩发布后再切换关联试卷")
		}
		var hasReturned bool
		if err := tx.QueryRow(r.Context(), `SELECT EXISTS (
			SELECT 1 FROM assignments a
			JOIN assignment_submissions asub ON asub.assignment_id = a.id
			WHERE a.batch_id = $1 AND asub.state = 'returned'
		)`, live.ID).Scan(&hasReturned); err != nil {
			return linkRes{}, err
		}
		if hasReturned {
			return linkRes{}, errConflict("在线作业已有已发还答卷，无法整批切换关联试卷")
		}
		var oldPaperID *string
		paperIDs := []string{paperID}
		if live.PaperID != nil && *live.PaperID != paperID {
			oldPaperID = live.PaperID
			paperIDs = append(paperIDs, *oldPaperID)
		}
		sort.Strings(paperIDs)
		lockedPapers, err := qtx.LockPapersByIDs(r.Context(), paperIDs)
		if err != nil {
			return linkRes{}, err
		}
		paperByID := make(map[string]sqlcgen.Paper, len(lockedPapers))
		for _, lp := range lockedPapers {
			paperByID[lp.ID] = lp
		}
		targetPaper, ok := paperByID[paperID]
		if !ok || live.OwnerID != targetPaper.OwnerID {
			return linkRes{}, errForbidden("没有权限")
		}
		oldAutoDraftQIDs := make(map[string]bool)
		if oldPaperID != nil {
			if op, ok := paperByID[*oldPaperID]; ok && isAutoDraftPaper(&op) {
				for _, qid := range collectPaperQuestionIDsTx(r.Context(), qtx, []string{op.ID}) {
					oldAutoDraftQIDs[qid] = true
				}
			}
		}
		allQIDs := collectPaperQuestionIDsTx(r.Context(), qtx, paperIDs)
		if len(allQIDs) > 0 {
			if _, err := qtx.LockQuestionsByIDs(r.Context(), allQIDs); err != nil {
				return linkRes{}, err
			}
		}

		pqs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), paperID)
		if err != nil {
			return linkRes{}, err
		}
		pqByNo := make(map[string]*sourceQuestionInfo, len(pqs))
		for _, pq := range pqs {
			pqByNo[normalizeQuestionNo(pq.No)] = fromListPaperQuestionRow(pq)
		}
		items, err := qtx.ListPaperItemsByPaperID(r.Context(), paperID)
		if err != nil {
			return linkRes{}, err
		}
		itemByID := make(map[string]sqlcgen.PaperItem, len(items))
		itemByNo := make(map[string]sqlcgen.PaperItem, len(items))
		for _, it := range items {
			itemByID[it.ID] = it
			itemByNo[normalizeQuestionNo(it.No)] = it
		}

		lockedSubs, err := qtx.LockSubmissionsByBatchID(r.Context(), live.ID)
		if err != nil {
			return linkRes{}, err
		}
		rowsBySub := make(map[string][]sqlcgen.QuestionResult, len(lockedSubs))
		for _, ls := range lockedSubs {
			qrs, err := qtx.LockQuestionResultsBySubmissionID(r.Context(), ls.ID)
			if err != nil {
				return linkRes{}, err
			}
			rowsBySub[ls.ID] = qrs
		}
		if oldPaperID != nil {
			if op, ok := paperByID[*oldPaperID]; ok && isAutoDraftPaper(&op) {
				if _, err := qtx.LockPaperItemsByPaperID(r.Context(), op.ID); err != nil {
					return linkRes{}, err
				}
			}
		}
		isReturned := buildReturnedStudentCheckerTx(r.Context(), qtx, live)
		if err := prelockBatchSyncUsersAndMistakesTx(r.Context(), qtx, live.OwnerID, lockedSubs, rowsBySub, isReturned, allQIDs); err != nil {
			return linkRes{}, err
		}

		stamp := s.now()
		matched := 0
		var retiredFigs, retiredCorrs, oldExportKeys, resetResultIDs []string
		for _, ls := range lockedSubs {
			if ls.AnswerSheetWarning != nil {
				_ = qtx.ClearSubmissionAnswerSheetWarning(r.Context(), sqlcgen.ClearSubmissionAnswerSheetWarningParams{
					ID: ls.ID, UpdatedAt: stamp,
				})
			}
			subRet := isReturned(ls)
			subRows := rowsBySub[ls.ID]
			for _, row := range subRows {
				normNo := normalizeQuestionNo(row.QuestionNo)
				q := pqByNo[normNo]
				var linkedItem *sqlcgen.PaperItem
				if q != nil {
					if it, ok := itemByID[q.ID]; ok {
						linkedItem = &it
					}
				}
				if linkedItem == nil {
					if it, ok := itemByNo[normNo]; ok {
						linkedItem = &it
					}
				}
				nextRow := row
				if q != nil {
					qid := q.ID
					nextRow.PaperQuestionID = &qid
					nextRow.QuestionID = q.QuestionID
					matched++
					if math.Abs(row.MaxScore-q.MaxScore) > 1e-6 {
						nextRow.MaxScore = q.MaxScore
						if row.Status != "regrading" && (row.Status == "ok" || row.Score != nil || row.Verdict != "review") {
							nextRow.Status = "needs_review"
							nextRow.Verdict = "review"
							nextRow.Score = nil
							nextRow.ErrorTag = nil
							nextRow.Recheck = nil
							nextRow.StepScores = []byte("[]")
							nextRow.StepScoresOverridden = false
							nextRow.PartResults = []byte("[]")
							nextRow.TeacherOverridden = false
							resetResultIDs = append(resetResultIDs, row.ID)
						}
					} else if row.Status != "regrading" && row.Score != nil && *row.Score > q.MaxScore+1e-6 {
						nextRow.Status = "needs_review"
						nextRow.Verdict = "review"
						nextRow.Score = nil
						nextRow.ErrorTag = nil
						nextRow.Recheck = nil
						nextRow.StepScores = []byte("[]")
						nextRow.StepScoresOverridden = false
						nextRow.PartResults = []byte("[]")
						nextRow.TeacherOverridden = false
						resetResultIDs = append(resetResultIDs, row.ID)
					}
				} else {
					nextRow.PaperQuestionID = nil
					nextRow.QuestionID = nil
				}
				if linkedItem != nil {
					iid := linkedItem.ID
					nextRow.PaperItemID = &iid
					if nextRow.QuestionID == nil && linkedItem.QuestionID != "" {
						lqid := linkedItem.QuestionID
						nextRow.QuestionID = &lqid
					}
				} else {
					nextRow.PaperItemID = nil
				}
				nextRow.UpdatedAt = nextUpdatedAt(stamp, row.UpdatedAt)
				savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
				if err != nil {
					return linkRes{}, err
				}
				if q == nil {
					unbindDetachedQuestionOnMistakeTx(r.Context(), qtx, live.OwnerID, row, false, oldAutoDraftQIDs)
				}
				if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
					OwnerID: live.OwnerID, Result: savedRow, Slot: q,
					Now: stamp, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
				}); err != nil {
					return linkRes{}, err
				}
				if subRet && ls.StudentID != nil {
					if q == nil {
						unbindDetachedQuestionOnMistakeTx(r.Context(), qtx, *ls.StudentID, row, true, oldAutoDraftQIDs)
					}
					if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
						OwnerID: *ls.StudentID, Result: savedRow, Slot: q,
						HideAnalysis:   !live.Published || !live.ShowAnswers,
						Now:            stamp,
						RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
					}); err != nil {
						return linkRes{}, err
					}
				}
			}
			subStamp := nextUpdatedAt(stamp, ls.UpdatedAt)
			if len(subRows) > 0 {
				_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, ls, subStamp)
				if err != nil {
					return linkRes{}, err
				}
				if oldExp != nil && *oldExp != "" {
					oldExportKeys = append(oldExportKeys, *oldExp)
				}
				if oldExpDet != nil && *oldExpDet != "" {
					oldExportKeys = append(oldExportKeys, *oldExpDet)
				}
			} else if ls.ExportKey != nil || ls.ExportDetailedKey != nil {
				if err := qtx.ClearSubmissionExports(r.Context(), sqlcgen.ClearSubmissionExportsParams{
					ID: ls.ID, UpdatedAt: subStamp,
				}); err != nil {
					return linkRes{}, err
				}
				if ls.ExportKey != nil && *ls.ExportKey != "" {
					oldExportKeys = append(oldExportKeys, *ls.ExportKey)
				}
				if ls.ExportDetailedKey != nil && *ls.ExportDetailedKey != "" {
					oldExportKeys = append(oldExportKeys, *ls.ExportDetailedKey)
				}
			}
		}

		nextDraft := live.DraftStandard
		if ds := parseDraftStandard(live.DraftStandard); ds != nil && (ds.Status == "solving" || ds.Status == "generating") {
			nextDraft = nil
		}
		updatedBatch, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: &paperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers, DraftStandard: nextDraft,
		})
		if err != nil {
			return linkRes{}, err
		}
		if oldPaperID != nil {
			if err := cleanupOrphanedAutoDraftPaperTx(r.Context(), qtx, oldPaperID, live.ID, stamp, &retiredFigs); err != nil {
				return linkRes{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return linkRes{}, err
		}
		return linkRes{
			batch: updatedBatch, matched: matched, retiredFigs: retiredFigs,
			retiredCorrs: retiredCorrs, oldExportKeys: oldExportKeys, resetResultIDs: resetResultIDs,
		}, nil
	})
	if err != nil {
		return err
	}
	bg := context.Background()
	var relUndo releasedUndoAssets
	for _, rid := range out.resetResultIDs {
		mergeReleased(&relUndo, s.undo.InvalidateResult(rid))
	}
	if len(out.oldExportKeys) > 0 {
		s.deleteUnreferenced(bg, out.oldExportKeys)
	}
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), append(out.retiredCorrs, relUndo.Corrections...), relUndo.Slices, []string{b.OwnerID})
	s.bridge.WriteJSON(w, http.StatusOK, map[string]any{
		"batch":   s.maskAutoDraftBatch(r.Context(), out.batch),
		"matched": out.matched,
	})
	return nil
}
