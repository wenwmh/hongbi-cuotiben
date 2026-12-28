package papers

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type replaceRequest struct {
	Expected   string `json:"expectedQuestionId"`
	QuestionID string `json:"questionId"`
	UndoToken  string `json:"undoToken"`
}
type replaceResult struct {
	Previous   string `json:"previousQuestionId"`
	QuestionID string `json:"questionId"`
	UndoToken  string `json:"undoToken"`
}

func (s *Service) handleReplaceQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, itemID := chi.URLParam(r, "id"), chi.URLParam(r, "qid")
	var req replaceRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 8192, &req); err != nil {
		return err
	}
	if !validIDRe.MatchString(paperID) || !validIDRe.MatchString(itemID) || !validIDRe.MatchString(req.QuestionID) || !validIDRe.MatchString(req.Expected) || req.QuestionID == req.Expected || (req.UndoToken != "" && !validIDRe.MatchString(req.UndoToken)) {
		return errBadRequest("换题参数无效")
	}
	ctx := r.Context()
	result, err := withLockOrderRetry(ctx, func() (replaceResult, error) {
		out := replaceResult{Previous: req.Expected, QuestionID: req.QuestionID, UndoToken: uuid.NewString()}
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			return s.replaceSlot(ctx, tx, actor.ID, paperID, itemID, req, out.UndoToken)
		})
		return out, err
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, result)
	return nil
}

func (s *Service) replaceSlot(ctx context.Context, tx pgx.Tx, owner, paperID, itemID string, req replaceRequest, token string) error {
	qtx := s.q.WithTx(tx)
	paper, batches, err := lockPaperBatchesTx(ctx, qtx, paperID)
	if err != nil {
		return err
	}
	if paper.OwnerID != owner {
		return errForbidden("没有权限")
	}
	const locked = "试卷已发布或已有作答，请复制为草稿后换题"
	if paper.Status != "done" {
		return errConflict("请等待试卷处理完成")
	}
	for _, batch := range batches {
		if batch.Published {
			return errConflict(locked)
		}
	}
	questions, err := qtx.LockQuestionsByIDs(ctx, uniqueNonEmptySorted([]string{req.QuestionID, req.Expected}))
	if err != nil {
		return err
	}
	if len(questions) != 2 || questions[0].OwnerID != owner || questions[1].OwnerID != owner {
		return errNotFound("题目不可见")
	}
	prev, next := questions[0], questions[1]
	if next.ID != req.QuestionID {
		prev, next = next, prev
	}
	if next.PoolStatus == "incomplete" || (req.UndoToken == "" && next.PoolStatus != "verified") || !canAssembleFigures(next) {
		return errConflict("请先完成题目和配图审校")
	}
	slots, err := qtx.LockPaperItemsByPaper(ctx, sqlcgen.LockPaperItemsByPaperParams{PaperID: paperID, Column2: ""})
	if err != nil {
		return err
	}
	var item sqlcgen.PaperItem
	for _, slot := range slots {
		if slot.ID == itemID {
			item = slot
		}
		if slot.QuestionID == next.ID {
			return errConflict("本卷已包含该题")
		}
	}
	if item.ID == "" || item.OwnerID != owner {
		return errNotFound("卷内题目不存在")
	}
	if item.QuestionID != req.Expected {
		return errConflict("卷内题目已变化，请刷新后重试")
	}
	// Even a closed assignment or a finished submission protects the paper.
	var used bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM batches b WHERE b.paper_id=$1 AND
 (EXISTS(SELECT 1 FROM assignments WHERE batch_id=b.id) OR EXISTS(SELECT 1 FROM submissions WHERE batch_id=b.id)))
 OR EXISTS(SELECT 1 FROM question_results WHERE paper_item_id=$2 OR paper_question_id=$2)
 OR EXISTS(SELECT 1 FROM mistakes WHERE paper_question_id=$2)`, paperID, itemID).Scan(&used); err != nil {
		return err
	}
	if used {
		return errConflict(locked)
	}
	oldParts := parseQuestionParts(prev.Parts)
	newParts := parseQuestionParts(next.Parts)
	if prev.Subject != next.Subject || prev.Kind != next.Kind || len(oldParts) != len(newParts) {
		return errConflict("学科、题型或小问数量已变化，请刷新后重试")
	}
	for i, part := range newParts {
		if part.Kind != oldParts[i].Kind {
			return errConflict("小问题型已变化，请刷新后重试")
		}
	}
	var scores, rubric []byte
	if req.UndoToken != "" {
		err = tx.QueryRow(ctx, `SELECT part_scores_override,rubric_override FROM paper_item_replacements
 WHERE item_id=$1 AND token=$2 AND previous_question_id=$3 AND replacement_id=$4 AND replaced_at=$5`,
			itemID, req.UndoToken, next.ID, prev.ID, item.UpdatedAt).Scan(&scores, &rubric)
		if errors.Is(err, pgx.ErrNoRows) {
			return errConflict("换题记录已变化，请刷新后重试")
		}
		if err != nil {
			return err
		}
		override := parsePartScoreOverrideMap(scores)
		// A nil override would silently rescale changed parts instead of validating the saved slot.
		if override == nil {
			override = map[string]float64{}
		}
		if _, _, err := resolveCompositeSlotScores(newParts, next.DefaultMaxScore, &item.MaxScore, override); err != nil {
			return errConflict("原题小问或分值已变化，请刷新后重试")
		}
	} else {
		scores, err = replacementScores(oldParts, newParts, next.DefaultMaxScore, item)
		if err != nil {
			return err
		}
	}
	stamp := nextUpdatedAt(s.now(), paper.UpdatedAt, item.UpdatedAt)
	_, err = tx.Exec(ctx, `INSERT INTO paper_item_replacements(item_id,token,previous_question_id,replacement_id,replaced_at,part_scores_override,rubric_override)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(item_id) DO UPDATE SET token=excluded.token,
 previous_question_id=excluded.previous_question_id,replacement_id=excluded.replacement_id,replaced_at=excluded.replaced_at,
 part_scores_override=excluded.part_scores_override,rubric_override=excluded.rubric_override`,
		itemID, token, prev.ID, next.ID, stamp, item.PartScoresOverride, item.RubricOverride)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE paper_items SET question_id=$2,part_scores_override=$3,rubric_override=$4,updated_at=$5 WHERE id=$1`, itemID, next.ID, scores, rubric, stamp)
	if err != nil {
		return err
	}
	if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{itemID}, paperID, next.FigureImageKey, parseStructuredOptions(next.StructuredOptions), newParts); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE questions q SET usage_count=(SELECT count(*) FROM paper_items pi WHERE pi.question_id=q.id)
 WHERE q.id IN ($1,$2) AND q.owner_id=$3`, prev.ID, next.ID, owner)
	if err != nil {
		return err
	}
	return qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{ID: paperID, UpdatedAt: stamp})
}

func replacementScores(oldParts, newParts []QuestionPart, defaultScore float64, item sqlcgen.PaperItem) ([]byte, error) {
	if len(oldParts) == 0 {
		return nil, nil
	}
	oldParts = applyPartScoresOverride(oldParts, parsePartScoreOverrideMap(item.PartScoresOverride))
	mapped := map[string]float64{}
	for i, p := range newParts {
		mapped[p.ID] = oldParts[i].MaxScore
	}
	_, scores, err := resolveCompositeSlotScores(newParts, defaultScore, &item.MaxScore, mapped)
	if err != nil {
		return nil, err
	}
	return mustJSON(scores), nil
}
