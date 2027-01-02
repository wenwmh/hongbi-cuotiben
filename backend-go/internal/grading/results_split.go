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

type splitResultPartReq struct {
	QuestionNo         string   `json:"questionNo"`
	PaperQuestionID    *string  `json:"paperQuestionId"`
	MaxScore           float64  `json:"maxScore"`
	Score              *float64 `json:"score"`
	Verdict            *string  `json:"verdict"`
	StudentAnswerLatex *string  `json:"studentAnswerLatex"`
	Comment            *string  `json:"comment"`
	Page               *int     `json:"page"`
	AnchorY            *float64 `json:"anchorY"`
}

type splitResultReq struct {
	Parts       []splitResultPartReq `json:"parts"`
	AutoRegrade bool                 `json:"autoRegrade"`
}

func (s *Service) handleSplitResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req splitResultReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if len(req.Parts) < 2 || len(req.Parts) > 12 {
		return errBadRequest("数据校验失败")
	}
	for i := range req.Parts {
		p := &req.Parts[i]
		p.QuestionNo = strings.TrimSpace(p.QuestionNo)
		if p.QuestionNo == "" || len([]rune(p.QuestionNo)) > 64 || !noNul(p.QuestionNo) || !isValidScore(p.MaxScore) {
			return errBadRequest("数据校验失败")
		}
		if p.PaperQuestionID != nil && strings.TrimSpace(*p.PaperQuestionID) != "" {
			validSlot, vErr := validateID(strings.TrimSpace(*p.PaperQuestionID))
			if vErr != nil {
				return vErr
			}
			p.PaperQuestionID = &validSlot
		}
		if p.Score != nil && !isValidScore(*p.Score) {
			return errBadRequest("数据校验失败")
		}
		if p.Verdict != nil && !allowedVerdicts[*p.Verdict] {
			return errBadRequest("数据校验失败")
		}
		if p.Page != nil && (*p.Page < 1 || *p.Page > 200) {
			return errBadRequest("数据校验失败")
		}
		if p.AnchorY != nil && (*p.AnchorY < 0 || *p.AnchorY > 1000) {
			return errBadRequest("数据校验失败")
		}
		if p.StudentAnswerLatex != nil && (!noNul(*p.StudentAnswerLatex) || len([]rune(*p.StudentAnswerLatex)) > 100000) {
			return errBadRequest("数据校验失败")
		}
		if p.Comment != nil && (!noNul(*p.Comment) || len([]rune(*p.Comment)) > 100000) {
			return errBadRequest("数据校验失败")
		}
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
	if req.AutoRegrade {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			return err
		}
	}

	type splitOut struct {
		rows         []sqlcgen.QuestionResult
		oldExp       *string
		oldExpDet    *string
		retiredFigs  []string
		retiredCorrs []string
		retiredSlice *string
		ownerID      string
	}
	out, err := withTransientRetry(r.Context(), func() (splitOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return splitOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveBatch, sub, all, err := lockSubmissionResultsContextTx(r.Context(), qtx, b.ID, target.SubmissionID)
		if err != nil {
			return splitOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return splitOut{}, err
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再拆分题目",
			"该答卷已发还给学生，无法拆分题目",
		); err != nil {
			return splitOut{}, err
		}
		idx := -1
		for i, row := range all {
			if row.ID == target.ID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return splitOut{}, errNotFound("记录不存在")
		}
		live := all[idx]
		if sub.Status != "done" || live.Status == "regrading" {
			return splitOut{}, errConflict("本题正在处理中，暂不可拆分")
		}

		var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
		if liveBatch.PaperID != nil {
			if rows, pErr := qtx.ListPaperQuestionsByPaperID(r.Context(), *liveBatch.PaperID); pErr == nil {
				pqs = rows
			}
		}
		assignedSlots, err := resolveSplitPartSlots(live, all, req.Parts, pqs)
		if err != nil {
			return splitOut{}, err
		}
		for _, p := range req.Parts {
			if p.Score != nil && *p.Score > p.MaxScore {
				return splitOut{}, errBadRequest(fmt.Sprintf("题号「%s」得分不得大于满分", p.QuestionNo))
			}
			if p.Page != nil && sub.PageCount > 0 && *p.Page > int(sub.PageCount) {
				return splitOut{}, errBadRequest(fmt.Sprintf("题号「%s」页码(%d)超出原卷总页数(%d)", p.QuestionNo, *p.Page, sub.PageCount))
			}
		}

		shift := int32(len(req.Parts) - 1)
		for i := len(all) - 1; i > idx; i-- {
			moved := all[i]
			moved.OrderIndex += shift
			moved.UpdatedAt = nextUpdatedAt(s.now(), moved.UpdatedAt)
			if _, err := upsertQuestionResultTx(r.Context(), qtx, moved); err != nil {
				return splitOut{}, err
			}
		}

		type createdEntry struct {
			row      sqlcgen.QuestionResult
			matchedQ *sourceQuestionInfo
			reqID    string
		}
		created := make([]createdEntry, 0, len(req.Parts))
		sourceUnlocated := unlocatedForEdit(live)
		var inhPage int
		var inhPages []int
		var inhAnchorY *float64
		if !sourceUnlocated {
			rawP := parseIntSlice(live.Pages)
			if len(rawP) == 0 {
				rawP = []int{int(live.Page)}
			}
			inhPage, inhPages, inhAnchorY, _ = normalizeResultPages(int(live.Page), rawP, int(sub.PageCount), live.AnchorY)
		}

		for i, part := range req.Parts {
			isFirst := i == 0
			matchedQ := assignedSlots[i]
			// Zero alone cannot settle a new mastery part or an unlocated omission.
			if part.Verdict == nil && (part.MaxScore == 0 || sourceUnlocated && part.Score == nil) {
				review := "review"
				part.Verdict, part.Score = &review, nil
			} else if part.MaxScore == 0 && part.Score == nil && part.Verdict != nil && *part.Verdict != "review" {
				part.Score = new(float64)
			}
			score, verdict, status, gErr := resolveSplitPartGrade(req.AutoRegrade, isFirst, live.Score, part.Score, part.Verdict, part.MaxScore)
			if gErr != nil {
				return splitOut{}, gErr
			}

			partPage := int(live.Page)
			var partPages []int
			var partAnchorY *float64
			if part.Page != nil {
				partPage = *part.Page
				partPages = []int{*part.Page}
				if part.AnchorY != nil {
					partAnchorY = part.AnchorY
				} else if *part.Page == int(live.Page) {
					partAnchorY = live.AnchorY
				}
			} else if !sourceUnlocated {
				partPage = inhPage
				partPages = inhPages
				partAnchorY = inhAnchorY
				if part.AnchorY != nil {
					partAnchorY = part.AnchorY
				}
			} else {
				partPages = []int{}
				if part.AnchorY != nil {
					partAnchorY = part.AnchorY
				}
			}

			var pqID, qID, itemID *string
			if matchedQ != nil {
				id := matchedQ.ID
				pqID = &id
				qID = matchedQ.QuestionID
				if it, iErr := qtx.GetPaperItemByID(r.Context(), matchedQ.ID); iErr == nil {
					iid := it.ID
					itemID = &iid
				}
			}
			var partReqID string
			var regradeOpts []byte
			if req.AutoRegrade {
				partReqID = uuid.NewString()
				regradeOpts = mustJSON(RegradeOptions{RequestID: partReqID})
			}
			rowID := uuid.NewString()
			updAt := s.now()
			stuAns := derefStr(part.StudentAnswerLatex)
			stuSteps := []byte("[]")
			var errTag *string
			comment := derefStr(part.Comment)
			var wrongEx *string
			var aiMeta []byte
			if isFirst {
				rowID = live.ID
				updAt = nextUpdatedAt(s.now(), live.UpdatedAt)
				if part.StudentAnswerLatex == nil {
					stuAns = live.StudentAnswerLatex
				}
				stuSteps = live.StudentSteps
				if verdict != "correct" {
					errTag = live.ErrorTag
				}
				if part.Comment == nil {
					comment = live.Comment
				}
				wrongEx = live.WrongExcerptLatex
				aiMeta = live.AiMeta
			}
			savedRow, err := upsertQuestionResultTx(r.Context(), qtx, sqlcgen.QuestionResult{
				ID:                 rowID,
				SubmissionID:       sub.ID,
				PaperQuestionID:    pqID,
				QuestionID:         qID,
				PaperItemID:        itemID,
				OrderIndex:         int32(idx + i),
				QuestionNo:         part.QuestionNo,
				Page:               int32(partPage),
				Pages:              mustJSON(partPages),
				AnchorY:            partAnchorY,
				Verdict:            verdict,
				Score:              score,
				MaxScore:           part.MaxScore,
				Status:             status,
				StudentAnswerLatex: stuAns,
				AnswerRegions:      []byte("[]"),
				PartResults:        []byte("[]"),
				Comment:            comment,
				WrongExcerptLatex:  wrongEx,
				StudentSteps:       stuSteps,
				StepScores:         []byte("[]"),
				ErrorTag:           errTag,
				TeacherOverridden:  !req.AutoRegrade,
				AiMeta:             aiMeta,
				RegradeOptions:     regradeOpts,
				UpdatedAt:          updAt,
			})
			if err != nil {
				return splitOut{}, err
			}
			st, rs := grader.RecheckAuditNotRequested, "teacher_overridden"
			if err := updateRecheckAuditTx(r.Context(), tx, savedRow.ID, recheckAuditState{Status: &st, Reason: &rs}); err != nil {
				return splitOut{}, err
			}
			created = append(created, createdEntry{row: savedRow, matchedQ: matchedQ, reqID: partReqID})
		}

		if err := qtx.DeleteSpatialRegionsByTargetID(r.Context(), live.ID); err != nil {
			return splitOut{}, err
		}
		resIDs := []string{live.ID}
		qIDs := []*string{live.QuestionID}
		for _, c := range created {
			resIDs = append(resIDs, c.row.ID)
			qIDs = append(qIDs, c.row.QuestionID)
			if c.matchedQ != nil {
				qIDs = append(qIDs, c.matchedQ.QuestionID)
			}
		}
		if err := prelockUsersAndMistakesTx(r.Context(), qtx, liveBatch.OwnerID, sub.StudentID, resIDs, qIDs); err != nil {
			return splitOut{}, err
		}
		var retiredFigs, retiredCorrs []string
		for _, c := range created {
			resolved, _ := withHistoricalIDsTx(r.Context(), qtx, []sqlcgen.QuestionResult{c.row})
			if _, err := syncMistakeTx(r.Context(), qtx, syncMistakeOpts{
				OwnerID: liveBatch.OwnerID, Result: resolved[0], Slot: c.matchedQ,
				Now: s.now(), RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
			}); err != nil {
				return splitOut{}, err
			}
			if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, resolved[0], c.matchedQ, s.now(), &retiredFigs, &retiredCorrs); err != nil {
				return splitOut{}, err
			}
		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return splitOut{}, err
		}
		outRows := make([]sqlcgen.QuestionResult, 0, len(created))
		for _, c := range created {
			outRows = append(outRows, c.row)
			if req.AutoRegrade {
				if err := s.enqueueRegradeQuestionTx(r.Context(), tx, RegradeQuestionArgs{
					ResultID: c.row.ID, BatchID: liveBatch.ID, SubmissionID: sub.ID, RequestID: c.reqID,
				}); err != nil {
					return splitOut{}, err
				}
			}
			if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, c.row); err != nil {
				return splitOut{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return splitOut{}, err
		}
		return splitOut{
			rows: outRows, oldExp: oldExp, oldExpDet: oldExpDet,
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
	views := make([]QuestionResultView, 0, len(out.rows))
	for _, row := range out.rows {
		views = append(views, toQuestionResultView(row))
	}
	s.bridge.WriteJSON(w, http.StatusOK, views)
	return nil
}
