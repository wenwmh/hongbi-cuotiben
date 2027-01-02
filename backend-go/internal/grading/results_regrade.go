package grading

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

func isRecheckRubricCompatibleTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	liveBatch sqlcgen.Batch,
	live sqlcgen.QuestionResult,
	slot *sourceQuestionInfo,
	rc QuestionRecheck,
) bool {
	if len(rc.StepScores) == 0 || rc.Score == nil {
		return false
	}
	var sumCents int64
	for _, st := range rc.StepScores {
		sumCents += int64(math.Round(st.Score * 100))
	}
	if sumCents != int64(math.Round(*rc.Score*100)) {
		return false
	}
	var authRubric []RubricItem
	hasAuth := false
	pqFromAutoDraft := false
	if slot != nil && slot.PaperID != "" {
		if p, err := q.GetPaperByID(ctx, slot.PaperID); err == nil && isAutoDraftPaper(&p) {
			pqFromAutoDraft = true
		}
	}
	if slot != nil && !pqFromAutoDraft {
		authRubric = slot.Rubric
		hasAuth = true
	} else if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && ds.Status == "ready" {
		normNo := normalizeQuestionNo(live.QuestionNo)
		for _, dq := range ds.Questions {
			if normalizeQuestionNo(dq.No) == normNo {
				authRubric = dq.Rubric
				hasAuth = true
				break
			}
		}
	}
	if !hasAuth {
		return true
	}
	if len(authRubric) == 0 {
		for _, st := range rc.StepScores {
			if st.StepID != "" {
				return false
			}
		}
		return true
	}
	if len(rc.StepScores) != len(authRubric) {
		return false
	}
	byID := make(map[string]RubricItem, len(authRubric))
	for _, rb := range authRubric {
		byID[rb.ID] = rb
	}
	seen := make(map[string]bool, len(rc.StepScores))
	for _, st := range rc.StepScores {
		if st.StepID == "" || seen[st.StepID] {
			return false
		}
		target, ok := byID[st.StepID]
		if !ok {
			return false
		}
		seen[st.StepID] = true
		if math.Round(st.MaxScore*100) != math.Round(target.Points*100) || strings.TrimSpace(st.Step) != strings.TrimSpace(target.Step) {
			return false
		}
	}
	return true
}

type regradeResultReq struct {
	Instructions     *string         `json:"instructions"`
	PromptTemplateID json.RawMessage `json:"promptTemplateId"`
}

func (s *Service) handleRegradeResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req regradeResultReq
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if req.Instructions != nil && (!noNul(*req.Instructions) || len([]rune(*req.Instructions)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	hasPrompt, promptVal, err := parseOptionalNullableID(req.PromptTemplateID)
	if err != nil {
		return err
	}

	origQR, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	_, b, err := s.readSub(r.Context(), actor, origQR.SubmissionID)
	if err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	reqID := uuid.NewString()
	var promptOpt *NullableString
	if hasPrompt {
		promptOpt = &NullableString{Value: promptVal}
	}
	opts := RegradeOptions{RequestID: reqID, Instructions: req.Instructions, PromptTemplateID: promptOpt}

	var retiredFigs, retiredCorrs []string
	var oldExp, oldExpDet *string
	var stuOwnerID string
	savedRow, err := withTransientRetry(r.Context(), func() (sqlcgen.QuestionResult, error) {
		retiredFigs, retiredCorrs, oldExp, oldExpDet, stuOwnerID = nil, nil, nil, nil, ""
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: prompt_templates -> batches -> submissions -> question_results
		if hasPrompt && promptVal != nil && !prompts.IsBuiltinID(*promptVal) {
			if _, err := qtx.LockPromptTemplateByID(r.Context(), *promptVal); err != nil && !db.IsNotFound(err) {
				return sqlcgen.QuestionResult{}, err
			}
		}
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return sqlcgen.QuestionResult{}, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		sub, err := qtx.LockSubmissionByID(r.Context(), origQR.SubmissionID)
		if err != nil {
			return sqlcgen.QuestionResult{}, errNotFound("记录不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), origQR.ID)
		if err != nil {
			return sqlcgen.QuestionResult{}, errNotFound("记录不存在")
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再重新批改",
			"该答卷已发还给学生，无法重新批改",
		); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if hasPrompt && promptVal != nil {
			if err := validateGradePromptTemplateTx(r.Context(), qtx, liveBatch.OwnerID, *promptVal); err != nil {
				return sqlcgen.QuestionResult{}, err
			}
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return sqlcgen.QuestionResult{}, errConflict("本题正在处理中")
		}
		okRegrade, err := canRegradeTx(r.Context(), qtx, liveBatch.PaperID, []sqlcgen.QuestionResult{live})
		if err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if !okRegrade {
			return sqlcgen.QuestionResult{}, errConflict(inconsistentStandardMsg)
		}

		next := live
		next.Status = "regrading"
		next.RegradeOptions = mustJSON(opts)
		next.UpdatedAt = nextUpdatedAt(s.now(), live.UpdatedAt)
		saved, err := upsertQuestionResultTx(r.Context(), qtx, next)
		if err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		// Keep lock order: question_results -> submissions (recompute) -> users -> mistakes
		if _, oldExp, oldExpDet, err = recomputeSubmissionTx(r.Context(), qtx, sub, nextUpdatedAt(s.now(), sub.UpdatedAt)); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != liveBatch.OwnerID {
			stuOwnerID = *sub.StudentID
		}
		if err := revokeTeacherAndStudentMistakesForSubResultsTx(
			r.Context(), tx, qtx, liveBatch.OwnerID,
			[]sqlcgen.Submission{sub}, []sqlcgen.QuestionResult{saved},
			false, saved.UpdatedAt, &retiredFigs, &retiredCorrs,
		); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if err := s.enqueueRegradeQuestionTx(r.Context(), tx, RegradeQuestionArgs{
			ResultID:         saved.ID,
			BatchID:          liveBatch.ID,
			SubmissionID:     saved.SubmissionID,
			RequestID:        reqID,
			Instructions:     derefStr(req.Instructions),
			PromptTemplateID: promptOpt,
		}); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, saved); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.QuestionResult{}, err
		}
		return saved, nil
	})
	if err != nil {
		return err
	}

	relUndo := s.undo.InvalidateResult(origQR.ID)
	bg := context.Background()
	s.deleteStorageKeys(bg, oldExp, oldExpDet)
	owners := []string{b.OwnerID}
	if stuOwnerID != "" {
		owners = append(owners, stuOwnerID)
	}
	s.cleanupRetiredAssets(
		bg,
		append(retiredFigs, relUndo.Figures...),
		append(retiredCorrs, relUndo.Corrections...),
		relUndo.Slices,
		owners,
	)
	s.bridge.WriteJSON(w, http.StatusAccepted, toQuestionResultView(savedRow))
	return nil
}
