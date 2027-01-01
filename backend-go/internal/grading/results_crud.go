package grading

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type createResultReq struct {
	QuestionNo         string   `json:"questionNo"`
	PaperQuestionID    *string  `json:"paperQuestionId"`
	Page               *int     `json:"page"`
	AnchorY            *float64 `json:"anchorY"`
	MaxScore           *float64 `json:"maxScore"`
	Score              *float64 `json:"score"`
	Verdict            *string  `json:"verdict"`
	StudentAnswerLatex *string  `json:"studentAnswerLatex"`
	Comment            *string  `json:"comment"`
	AutoRegrade        bool     `json:"autoRegrade"`
}

func (s *Service) handleCreateResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req createResultReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	req.QuestionNo = strings.TrimSpace(req.QuestionNo)
	if req.QuestionNo == "" || len([]rune(req.QuestionNo)) > 64 || !noNul(req.QuestionNo) {
		return errBadRequest("数据校验失败")
	}
	targetSlotID := ""
	if req.PaperQuestionID != nil && strings.TrimSpace(*req.PaperQuestionID) != "" {
		validSlot, vErr := validateID(strings.TrimSpace(*req.PaperQuestionID))
		if vErr != nil {
			return vErr
		}
		targetSlotID = validSlot
	}
	pageNum := 1
	if req.Page != nil {
		pageNum = *req.Page
	}
	if pageNum < 1 || pageNum > 200 {
		return errBadRequest("数据校验失败")
	}
	if req.AnchorY != nil && (*req.AnchorY < 0 || *req.AnchorY > 1000) {
		return errBadRequest("数据校验失败")
	}
	maxScore := 5.0
	if req.MaxScore != nil {
		maxScore = *req.MaxScore
	}
	if !isValidScore(maxScore) {
		return errBadRequest("数据校验失败")
	}
	if req.Score != nil && !isValidScore(*req.Score) {
		return errBadRequest("数据校验失败")
	}
	if req.Verdict != nil && !allowedVerdicts[*req.Verdict] {
		return errBadRequest("数据校验失败")
	}
	if req.StudentAnswerLatex != nil && (!noNul(*req.StudentAnswerLatex) || len([]rune(*req.StudentAnswerLatex)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	if req.Comment != nil && (!noNul(*req.Comment) || len([]rune(*req.Comment)) > 100000) {
		return errBadRequest("数据校验失败")
	}

	_, b, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	if req.AutoRegrade {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			return err
		}
	}

	type createOut struct {
		row          sqlcgen.QuestionResult
		oldExp       *string
		oldExpDet    *string
		retiredFigs  []string
		retiredCorrs []string
		ownerID      string
	}
	out, err := withTransientRetry(r.Context(), func() (createOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return createOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveBatch, sub, rows, err := lockSubmissionResultsContextTx(r.Context(), qtx, b.ID, sid)
		if err != nil {
			return createOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return createOut{}, err
		}
		if sub.Status != "done" {
			return createOut{}, errConflict("请等待答卷批改完成后再补录题目")
		}
		normNo := normalizeQuestionNo(req.QuestionNo)
		var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
		var matchingPQs []sqlcgen.ListPaperQuestionsByPaperIDRow
		var targetPQ *sqlcgen.ListPaperQuestionsByPaperIDRow
		if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
			pqs, _ = qtx.ListPaperQuestionsByPaperID(r.Context(), *liveBatch.PaperID)
			for i := range pqs {
				if targetSlotID != "" && pqs[i].ID == targetSlotID {
					targetPQ = &pqs[i]
				}
				if normalizeQuestionNo(pqs[i].No) == normNo {
					matchingPQs = append(matchingPQs, pqs[i])
				}
			}
		}
		if targetSlotID != "" {
			if targetPQ == nil {
				return createOut{}, errBadRequest("指定的试卷题目槽位不存在或不属于当前批次试卷")
			}
			for _, existing := range rows {
				exSlot := derefStr(existing.PaperItemID)
				if exSlot == "" {
					exSlot = derefStr(existing.PaperQuestionID)
				}
				if exSlot == targetSlotID {
					return createOut{}, errBadRequest(fmt.Sprintf("题号「%s」对应模块槽位已存在", req.QuestionNo))
				}
			}
		} else {
			if len(matchingPQs) > 1 {
				return createOut{}, errBadRequest(fmt.Sprintf("当前试卷存在多个题号为「%s」的模块题目，请指定 paperQuestionId", req.QuestionNo))
			}
			for _, existing := range rows {
				if normalizeQuestionNo(existing.QuestionNo) == normNo {
					return createOut{}, errBadRequest(fmt.Sprintf("题号「%s」已存在", req.QuestionNo))
				}
			}
		}
		if sub.PageCount > 0 && pageNum > int(sub.PageCount) {
			return createOut{}, errBadRequest(fmt.Sprintf("补录页码(%d)超出原卷总页数(%d)", pageNum, sub.PageCount))
		}

		var score *float64
		if req.Score != nil {
			sc := *req.Score
			score = &sc
		} else if !req.AutoRegrade {
			zero := 0.0
			score = &zero
		}
		if score != nil && *score > maxScore {
			return createOut{}, errBadRequest("得分不得大于满分")
		}
		verdict := "review"
		if req.Verdict != nil {
			verdict = *req.Verdict
		} else if !req.AutoRegrade && maxScore > 0 {
			if *score == maxScore {
				verdict = "correct"
			} else if *score == 0 {
				verdict = "wrong"
			} else {
				verdict = "partial"
			}
		}
		status := "ok"
		if req.AutoRegrade {
			score = nil
			verdict = "review"
			status = "regrading"
		} else if verdict == "review" && (req.Score == nil || req.Verdict == nil) {
			score = nil
			status = "needs_review"
		} else if inv := grader.ValidateScoreVerdictInvariant(verdict, score, maxScore); inv != nil {
			return createOut{}, errBadRequest("判定与分值矛盾：" + inv.Message)
		}

		var matchedQ *sourceQuestionInfo
		var paperItemID *string
		chosenPQ := targetPQ
		if chosenPQ == nil && len(matchingPQs) == 1 {
			chosenPQ = &matchingPQs[0]
		}
		if chosenPQ != nil {
			matchedQ = fromListPaperQuestionRow(*chosenPQ)
			if item, iErr := qtx.GetPaperItemByID(r.Context(), chosenPQ.ID); iErr == nil {
				id := item.ID
				paperItemID = &id
			}
		}

		comment := ""
		if req.Comment != nil {
			comment = *req.Comment
		} else if req.AutoRegrade {
			comment = "教师补录漏题，等待 AI 定向批改"
		}
		var reqID string
		var regradeOpts []byte
		if req.AutoRegrade {
			reqID = uuid.NewString()
			regradeOpts = mustJSON(RegradeOptions{RequestID: reqID})
		}
		var pqID, qID *string
		if matchedQ != nil {
			id := matchedQ.ID
			pqID = &id
			qID = matchedQ.QuestionID
		}
		at := s.now()
		newRow := sqlcgen.QuestionResult{
			ID:                 uuid.NewString(),
			SubmissionID:       sub.ID,
			PaperQuestionID:    pqID,
			QuestionID:         qID,
			PaperItemID:        paperItemID,
			OrderIndex:         int32(len(rows)),
			QuestionNo:         req.QuestionNo,
			Page:               int32(pageNum),
			Pages:              mustJSON([]int{pageNum}),
			AnchorY:            req.AnchorY,
			Verdict:            verdict,
			Score:              score,
			MaxScore:           maxScore,
			Status:             status,
			StudentAnswerLatex: derefStr(req.StudentAnswerLatex),
			AnswerRegions:      []byte("[]"),
			PartResults:        []byte("[]"),
			Comment:            comment,
			StudentSteps:       []byte("[]"),
			StepScores:         []byte("[]"),
			TeacherOverridden:  !req.AutoRegrade,
			RegradeOptions:     regradeOpts,
			UpdatedAt:          at,
		}
		savedRow, err := upsertQuestionResultTx(r.Context(), qtx, newRow)
		if err != nil {
			return createOut{}, err
		}
		if err := prelockUsersAndMistakesTx(r.Context(), qtx, liveBatch.OwnerID, sub.StudentID, []string{savedRow.ID}, []*string{savedRow.QuestionID}); err != nil {
			return createOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
			OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: matchedQ,
			Now: at, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
		}); err != nil {
			return createOut{}, err
		}
		if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, savedRow, matchedQ, at, &retiredFigs, &retiredCorrs); err != nil {
			return createOut{}, err
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return createOut{}, err
		}
		if req.AutoRegrade {
			if err := s.enqueueRegradeQuestionTx(r.Context(), tx, RegradeQuestionArgs{
				ResultID: savedRow.ID, BatchID: liveBatch.ID, SubmissionID: sub.ID, RequestID: reqID,
			}); err != nil {
				return createOut{}, err
			}
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, savedRow); err != nil {
			return createOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return createOut{}, err
		}
		return createOut{
			row: savedRow, oldExp: oldExp, oldExpDet: oldExpDet,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs, ownerID: liveBatch.OwnerID,
		}, nil
	})
	if err != nil {
		return err
	}
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	s.cleanupRetiredAssets(bg, out.retiredFigs, out.retiredCorrs, nil, []string{out.ownerID})
	s.bridge.WriteJSON(w, http.StatusCreated, toQuestionResultView(out.row))
	return nil
}

func (s *Service) handleDeleteResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	target, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	_, b, err := s.readSub(r.Context(), actor, target.SubmissionID)
	if err != nil {
		return err
	}

	type delOut struct {
		oldExp       *string
		oldExpDet    *string
		retiredFigs  []string
		retiredCorrs []string
		retiredSlice *string
		ownerID      string
	}
	out, err := withTransientRetry(r.Context(), func() (delOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return delOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveBatch, sub, all, err := lockSubmissionResultsContextTx(r.Context(), qtx, b.ID, target.SubmissionID)
		if err != nil {
			return delOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return delOut{}, err
		}
		var live *sqlcgen.QuestionResult
		var remaining []sqlcgen.QuestionResult
		for i := range all {
			if all[i].ID == target.ID {
				cp := all[i]
				live = &cp
			} else {
				remaining = append(remaining, all[i])
			}
		}
		if live == nil {
			return delOut{}, errNotFound("记录不存在")
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return delOut{}, errConflict("本题正在处理中")
		}

		for idx, row := range remaining {
			if int(row.OrderIndex) != idx {
				row.OrderIndex = int32(idx)
				row.UpdatedAt = nextUpdatedAt(s.now(), row.UpdatedAt)
				if _, err := upsertQuestionResultTx(r.Context(), qtx, row); err != nil {
					return delOut{}, err
				}
			}
		}

		if err := prelockUsersAndMistakesTx(r.Context(), qtx, liveBatch.OwnerID, sub.StudentID, []string{live.ID}, []*string{live.QuestionID}); err != nil {
			return delOut{}, err
		}
		resolved, err := withHistoricalIDsTx(r.Context(), qtx, []sqlcgen.QuestionResult{*live})
		if err != nil {
			return delOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		cleared := resolved[0]
		cleared.Verdict = "correct"
		if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
			OwnerID: liveBatch.OwnerID, Result: cleared, Now: s.now(),
			RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
		}); err != nil {
			return delOut{}, err
		}
		if err := removeStudentMistakesForResultTx(r.Context(), qtx, sub, liveBatch.OwnerID, resolved[0], s.now(), &retiredFigs, &retiredCorrs); err != nil {
			return delOut{}, err
		}
		if err := qtx.DeleteSpatialRegionsByTargetID(r.Context(), live.ID); err != nil {
			return delOut{}, err
		}
		if err := qtx.DeleteQuestionResultByID(r.Context(), live.ID); err != nil {
			return delOut{}, err
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return delOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return delOut{}, err
		}
		return delOut{
			oldExp: oldExp, oldExpDet: oldExpDet,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs,
			retiredSlice: live.AnswerSliceKey, ownerID: liveBatch.OwnerID,
		}, nil
	})
	if err != nil {
		return err
	}

	relUndo := s.undo.InvalidateResult(target.ID)
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	slices := append([]releasedSliceEntry(nil), relUndo.Slices...)
	if out.retiredSlice != nil {
		slices = append(slices, releasedSliceEntry{Key: *out.retiredSlice, ResultID: target.ID})
	}
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), append(out.retiredCorrs, relUndo.Corrections...), slices, []string{out.ownerID})
	w.WriteHeader(http.StatusNoContent)
	return nil
}
