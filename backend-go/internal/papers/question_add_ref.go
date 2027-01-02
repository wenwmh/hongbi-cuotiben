package papers

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func validateCreateDirectRequest(req *createPaperQuestionRequest) (
	parts []QuestionPart, rubric []RubricItem, kps []string, diagSpec []byte, effMax float64, err error,
) {
	if strings.TrimSpace(req.StemLatex) == "" || strings.ContainsRune(req.StemLatex, 0) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.Kind == "" {
		req.Kind = "written"
	}
	if !isValidQuestionKind(req.Kind) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.AnswerSource == "" {
		req.AnswerSource = "none"
	}
	if !isValidAnswerSource(req.AnswerSource) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.FigureKind == "" {
		req.FigureKind = "none"
	}
	if !isValidFigureKind(req.FigureKind) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.FigureMode == "" {
		req.FigureMode = "auto"
	}
	if !isValidFigureMode(req.FigureMode) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.OptionLayout == "" {
		req.OptionLayout = "auto"
	}
	if !isValidOptionLayout(req.OptionLayout) {
		return nil, nil, nil, nil, 0, errBadRequest("数据校验失败")
	}
	if req.MaxScore != nil {
		if err = validateScore(*req.MaxScore); err != nil {
			return nil, nil, nil, nil, 0, err
		}
	}
	for _, s := range []string{req.AnswerLatex, req.AnalysisLatex, derefStr(req.FigureSvg), derefStr(req.FigureTikz), derefStr(req.FigureCaption)} {
		if err = validateNoNul(s); err != nil {
			return nil, nil, nil, nil, 0, err
		}
	}
	if err = validateOptionsJSON(req.OptionsJson); err != nil {
		return nil, nil, nil, nil, 0, err
	}
	if err = validateStructuredOptions(req.StructuredOptions); err != nil {
		return nil, nil, nil, nil, 0, err
	}
	if err = validateSubFigureImageKeys(nil, nil, req.StructuredOptions, req.Parts); err != nil {
		return nil, nil, nil, nil, 0, err
	}
	parts, err = normalizeAndValidateParts(req.Parts)
	if err != nil {
		return nil, nil, nil, nil, 0, err
	}
	rubric, err = validateRubric(req.Rubric)
	if err != nil {
		return nil, nil, nil, nil, 0, err
	}
	kps, err = validateKnowledgePoints(req.KnowledgePoints)
	if err != nil {
		return nil, nil, nil, nil, 0, err
	}
	diagSpec, err = validateDiagramSpec(req.DiagramSpec)
	if err != nil {
		return nil, nil, nil, nil, 0, err
	}
	if len(parts) > 0 && req.MaxScore != nil && roundCents(*req.MaxScore) != roundCents(sumPartsMaxScore(parts)) {
		return nil, nil, nil, nil, 0, errBadRequest("复合题总分必须等于各小问分值之和")
	}
	effMax = alignCompositeMaxScore(parts, 5.0)
	if req.MaxScore != nil {
		effMax = *req.MaxScore
	}
	return parts, rubric, kps, diagSpec, effMax, nil
}

func (s *Service) addPoolReferenceToPaper(
	ctx context.Context, actor Actor, paperID, questionID, expectedVersion, no string, maxScore float64,
) (PaperQuestionView, error) {
	return withLockOrderRetry(ctx, func() (PaperQuestionView, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return PaperQuestionView{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		// Global lock order: batches (#2) -> papers (#3) -> questions (#4) -> assignments (#6) -> submissions (#7) -> paper_items (#10)
		livePaper, batches, err := lockPaperBatchesTx(ctx, qtx, paperID)
		if err != nil {
			return PaperQuestionView{}, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return PaperQuestionView{}, err
		}
		if livePaper.Status != "done" {
			return PaperQuestionView{}, errConflict("试卷尚未完成")
		}
		lockedQs, err := qtx.LockQuestionsByIDs(ctx, []string{questionID})
		if err != nil {
			return PaperQuestionView{}, err
		}
		if len(lockedQs) == 0 {
			return PaperQuestionView{}, errPrecondition("题库题目已删除，请重新核对原稿", nil)
		}
		q := lockedQs[0]
		if q.OwnerID != actor.ID || livePaper.OwnerID != actor.ID {
			return PaperQuestionView{}, errForbidden("没有权限")
		}
		if err := assertPaperBatchesNoHistoryTx(ctx, tx, qtx, livePaper, batches, addPaperQuestionBlockedMsg); err != nil {
			return PaperQuestionView{}, err
		}
		if q.PoolStatus != "verified" && q.PoolStatus != "candidate" {
			return PaperQuestionView{}, errConflict("题目内容或配图尚未完成审校，请先完成配图审校后再加入试卷")
		}
		if !canAssembleFigures(q) {
			return PaperQuestionView{}, errConflict("题目配图未就绪（缺少矢量图或存在未审位图），请先完成配图审校后再加入试卷")
		}
		if expectedVersion != "" && computeQuestionVersion(q) != expectedVersion {
			return PaperQuestionView{}, errPrecondition("题库题目内容已变化，请重新核对原稿", nil)
		}
		existingPQs, err := qtx.LockPaperQuestionsByPaper(ctx, sqlcgen.LockPaperQuestionsByPaperParams{PaperID: livePaper.ID, Column2: ""})
		if err != nil {
			return PaperQuestionView{}, err
		}
		existingSlotIDs := make([]string, len(existingPQs))
		maxOrder := int32(-1)
		for i, pq := range existingPQs {
			existingSlotIDs[i] = pq.ID
			if pq.OrderIndex > maxOrder {
				maxOrder = pq.OrderIndex
			}
		}
		if err := assertLockedSlotsNoHistoryTx(ctx, qtx, existingSlotIDs, "", addPaperQuestionBlockedMsg); err != nil {
			return PaperQuestionView{}, err
		}
		slotMax, slotOver, err := resolveCompositeSlotScores(parseQuestionParts(q.Parts), q.DefaultMaxScore, &maxScore, nil)
		if err != nil {
			return PaperQuestionView{}, err
		}
		stamp := nextUpdatedAt(s.now(), livePaper.UpdatedAt, q.UpdatedAt)
		savedView, err := writeSlotTx(ctx, qtx, livePaper.ID, livePaper.OwnerID, q, no, maxOrder+1, slotMax, slotOver, q.FigureImageKey, stamp)
		if err != nil {
			return PaperQuestionView{}, err
		}
		if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
			ID: q.ID, UsageCount: q.UsageCount + 1, UpdatedAt: stamp,
		}); err != nil {
			return PaperQuestionView{}, err
		}
		if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, livePaper.ID, stamp, &savedView); err != nil {
			return PaperQuestionView{}, err
		}
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID: livePaper.ID, UpdatedAt: stamp,
		}); err != nil {
			return PaperQuestionView{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return PaperQuestionView{}, err
		}
		return savedView, nil
	})
}
