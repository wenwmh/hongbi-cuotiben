package grading

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type mergeResultsReq struct {
	ResultIDs       []string `json:"resultIds"`
	QuestionNo      *string  `json:"questionNo"`
	PaperQuestionID *string  `json:"paperQuestionId"`
	MaxScore        *float64 `json:"maxScore"`
}

func (s *Service) handleMergeResults(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req mergeResultsReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if len(req.ResultIDs) < 2 || len(req.ResultIDs) > 12 {
		return errBadRequest("请至少选择 2 道不同的题目进行合并")
	}
	uniqueIDs := make(map[string]bool, len(req.ResultIDs))
	for _, id := range req.ResultIDs {
		if !validIDRe.MatchString(id) || uniqueIDs[id] {
			return errBadRequest("请至少选择 2 道不同的题目进行合并")
		}
		uniqueIDs[id] = true
	}
	if req.QuestionNo != nil {
		tr := strings.TrimSpace(*req.QuestionNo)
		if tr == "" || len([]rune(tr)) > 64 || !noNul(tr) {
			return errBadRequest("数据校验失败")
		}
		req.QuestionNo = &tr
	}
	if req.PaperQuestionID != nil && strings.TrimSpace(*req.PaperQuestionID) != "" {
		validSlot, vErr := validateID(strings.TrimSpace(*req.PaperQuestionID))
		if vErr != nil {
			return vErr
		}
		req.PaperQuestionID = &validSlot
	}
	if req.MaxScore != nil && !isValidScore(*req.MaxScore) {
		return errBadRequest("数据校验失败")
	}
	_, b, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}

	type mergeOut struct {
		row           sqlcgen.QuestionResult
		oldExp        *string
		oldExpDet     *string
		retiredFigs   []string
		retiredCorrs  []string
		retiredSlices []releasedSliceEntry
		ownerID       string
	}
	out, err := withTransientRetry(r.Context(), func() (mergeOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return mergeOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveBatch, sub, all, err := lockSubmissionResultsContextTx(r.Context(), qtx, b.ID, sid)
		if err != nil {
			return mergeOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return mergeOut{}, err
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再合并题目",
			"该答卷已发还给学生，无法合并题目",
		); err != nil {
			return mergeOut{}, err
		}
		if sub.Status != "done" {
			return mergeOut{}, errConflict("请等待答卷批改完成后再合并题目")
		}

		var positions []int
		var picked []sqlcgen.QuestionResult
		for i, row := range all {
			if uniqueIDs[row.ID] {
				positions = append(positions, i)
				picked = append(picked, row)
			}
		}
		if len(picked) != len(uniqueIDs) {
			return mergeOut{}, errBadRequest("部分题目不存在或不属于当前答卷")
		}
		for i := 1; i < len(positions); i++ {
			if positions[i] != positions[i-1]+1 {
				return mergeOut{}, errBadRequest("只能合并相邻连续的题目，请先取消筛选或核对题序")
			}
		}
		for _, p := range picked {
			if p.Status == "regrading" {
				return mergeOut{}, errConflict("所选题目正在重批中，暂不可合并")
			}
		}

		first := picked[0]
		rest := picked[1:]
		targetNo := first.QuestionNo
		if req.QuestionNo != nil && *req.QuestionNo != "" {
			targetNo = *req.QuestionNo
		}
		var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
		if liveBatch.PaperID != nil {
			if rows, pErr := qtx.ListPaperQuestionsByPaperID(r.Context(), *liveBatch.PaperID); pErr == nil {
				pqs = rows
			}
		}
		matchedQ, err := resolveMergeTargetSlot(picked, all, uniqueIDs, targetNo, req.PaperQuestionID, pqs)
		if err != nil {
			return mergeOut{}, err
		}
		md, err := computeMergedResultData(picked, int(sub.PageCount), req.MaxScore)
		if err != nil {
			return mergeOut{}, err
		}
		var linkedItemID *string
		if matchedQ != nil {
			if it, iErr := qtx.GetPaperItemByID(r.Context(), matchedQ.ID); iErr == nil {
				iid := it.ID
				linkedItemID = &iid
			}
		}

		mergedRow := first
		mergedRow.QuestionNo = targetNo
		if matchedQ != nil {
			id := matchedQ.ID
			mergedRow.PaperQuestionID = &id
			mergedRow.QuestionID = matchedQ.QuestionID
			mergedRow.PaperItemID = linkedItemID
		} else {
			mergedRow.PaperQuestionID = nil
			mergedRow.PaperItemID = nil
			mergedRow.QuestionID = nil
		}
		mergedRow.Page = int32(md.page)
		mergedRow.Pages = mustJSON(md.pages)
		mergedRow.AnchorY = md.anchorY
		mergedRow.AnswerRegions = mustJSON(md.regs)
		mergedRow.AnswerSliceKey = nil
		mergedRow.PartResults = []byte("[]")
		mergedRow.MaxScore = md.maxScore
		mergedRow.Score = md.score
		mergedRow.Verdict = md.verdict
		mergedRow.Status = md.status
		mergedRow.StudentAnswerLatex = md.ansLatex
		mergedRow.StudentSteps = mustJSON(md.steps)
		mergedRow.StepScores = mustJSON(md.stepScores)
		mergedRow.StepScoresOverridden = md.stepOverridden
		mergedRow.ErrorTag = md.errorTag
		mergedRow.Comment = md.comment
		mergedRow.WrongExcerptLatex = md.wrongExcerpt
		mergedRow.Recheck = nil
		mergedRow.TeacherOverridden = true
		mergedRow.UpdatedAt = nextUpdatedAt(s.now(), first.UpdatedAt)

		savedMerged, err := upsertQuestionResultTx(r.Context(), qtx, mergedRow)
		if err != nil {
			return mergeOut{}, err
		}
		st, rs := grader.RecheckAuditNotRequested, "teacher_overridden"
		if err := updateRecheckAuditTx(r.Context(), tx, savedMerged.ID, recheckAuditState{Status: &st, Reason: &rs}); err != nil {
			return mergeOut{}, err
		}

		restSet := make(map[string]bool, len(rest))
		for _, rr := range rest {
			restSet[rr.ID] = true
		}
		idx := 0
		for _, row := range all {
			if restSet[row.ID] {
				continue
			}
			cur := row
			if cur.ID == savedMerged.ID {
				cur = savedMerged
			}
			if int(cur.OrderIndex) != idx {
				cur.OrderIndex = int32(idx)
				cur.UpdatedAt = nextUpdatedAt(s.now(), cur.UpdatedAt)
				updated, err := upsertQuestionResultTx(r.Context(), qtx, cur)
				if err != nil {
					return mergeOut{}, err
				}
				if updated.ID == savedMerged.ID {
					savedMerged = updated
				}
			}
			idx++
		}

		resIDs := make([]string, 0, len(picked))
		qIDs := make([]*string, 0, len(picked)+1)
		for _, p := range picked {
			resIDs = append(resIDs, p.ID)
			qIDs = append(qIDs, p.QuestionID)
		}
		if matchedQ != nil {
			qIDs = append(qIDs, matchedQ.QuestionID)
		}
		if err := prelockUsersAndMistakesTx(r.Context(), qtx, liveBatch.OwnerID, sub.StudentID, resIDs, qIDs); err != nil {
			return mergeOut{}, err
		}

		var retiredFigs, retiredCorrs []string
		resolvedRest, _ := withHistoricalIDsTx(r.Context(), qtx, rest)
		for _, rr := range resolvedRest {
			cleared := rr
			cleared.Verdict = "correct"
			if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
				OwnerID: liveBatch.OwnerID, Result: cleared, Now: s.now(),
				RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
			}); err != nil {
				return mergeOut{}, err
			}
			if err := removeStudentMistakesForResultTx(r.Context(), qtx, sub, liveBatch.OwnerID, rr, liveBatch.Published && liveBatch.ShowAnswers, s.now(), &retiredFigs, &retiredCorrs); err != nil {
				return mergeOut{}, err
			}
			if err := qtx.DeleteSpatialRegionsByTargetID(r.Context(), rr.ID); err != nil {
				return mergeOut{}, err
			}
			if err := qtx.DeleteQuestionResultByID(r.Context(), rr.ID); err != nil {
				return mergeOut{}, err
			}
		}
		if err := qtx.DeleteSpatialRegionsByTargetID(r.Context(), first.ID); err != nil {
			return mergeOut{}, err
		}
		if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
			OwnerID: liveBatch.OwnerID, Result: savedMerged, Slot: matchedQ,
			Now: s.now(), RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
		}); err != nil {
			return mergeOut{}, err
		}
		if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedMerged, matchedQ, s.now(), &retiredFigs, &retiredCorrs); err != nil {
			return mergeOut{}, err
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return mergeOut{}, err
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, savedMerged); err != nil {
			return mergeOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return mergeOut{}, err
		}
		return mergeOut{
			row: savedMerged, oldExp: oldExp, oldExpDet: oldExpDet,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs,
			retiredSlices: md.retiredSlices, ownerID: liveBatch.OwnerID,
		}, nil
	})
	if err != nil {
		return err
	}

	var relUndo releasedUndoAssets
	for rid := range uniqueIDs {
		mergeReleased(&relUndo, s.undo.InvalidateResult(rid))
	}
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), append(out.retiredCorrs, relUndo.Corrections...), append(out.retiredSlices, relUndo.Slices...), []string{out.ownerID})
	s.bridge.WriteJSON(w, http.StatusOK, toQuestionResultView(out.row))
	return nil
}
