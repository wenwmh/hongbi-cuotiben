package papers

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func writeSlotTx(
	ctx context.Context, qtx *sqlcgen.Queries, paperID, ownerID string,
	q sqlcgen.LockQuestionsByIDsRow, no string, orderIdx int32, maxScore float64,
	override map[string]float64, figKey *string, at time.Time,
) (PaperQuestionView, error) {
	slotID := uuid.NewString()
	var overJSON []byte
	if override != nil {
		overJSON = mustJSON(override)
	}
	if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
		ID: slotID, PaperID: paperID, QuestionID: q.ID, OwnerID: ownerID,
		OrderIndex: orderIdx, No: no, MaxScore: maxScore,
		PartScoresOverride: overJSON, RubricOverride: nil, CreatedAt: at, UpdatedAt: at,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	qv := pqRowToView(
		slotID, paperID, ownerID, q.ID, orderIdx, no, q.Kind, maxScore,
		overJSON, q.StemLatex, q.OptionsJson, q.StructuredOptions, q.OptionLayout, q.Parts,
		q.AnswerLatex, q.AnalysisLatex, q.AnswerSource, q.FigureKind, q.DiagramSpec,
		q.FigureSvg, q.FigureTikz, q.FigureCaption, figKey, q.FigureMode,
		q.KnowledgePoints, q.Rubric, q.NormalizedText, q.HasEmbedding, q.EmbeddingSpace,
		at, at,
	)
	qv.PoolStatus = q.PoolStatus
	attachPaperQuestionReadiness(&qv, q.ReviewedSvgHash, q.HasAnswerConflict, q.MathWitnessStatus, q.IsPlaceholderStem)
	return qv, nil
}

func writeSlotFromUpsertedTx(
	ctx context.Context, qtx *sqlcgen.Queries, paperID, ownerID string,
	q sqlcgen.UpsertQuestionRow, no string, orderIdx int32, maxScore float64,
	override map[string]float64, figKey *string, _ string, at time.Time,
) (PaperQuestionView, error) {
	slotID := uuid.NewString()
	var overJSON []byte
	if override != nil {
		overJSON = mustJSON(override)
	}
	if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
		ID: slotID, PaperID: paperID, QuestionID: q.ID, OwnerID: ownerID,
		OrderIndex: orderIdx, No: no, MaxScore: maxScore,
		PartScoresOverride: overJSON, RubricOverride: nil, CreatedAt: at, UpdatedAt: at,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	qv := pqRowToView(
		slotID, paperID, ownerID, q.ID, orderIdx, no, q.Kind, maxScore,
		overJSON, q.StemLatex, q.OptionsJson, q.StructuredOptions, q.OptionLayout, q.Parts,
		q.AnswerLatex, q.AnalysisLatex, q.AnswerSource, q.FigureKind, q.DiagramSpec,
		q.FigureSvg, q.FigureTikz, q.FigureCaption, figKey, q.FigureMode,
		q.KnowledgePoints, q.Rubric, q.NormalizedText, q.HasEmbedding, q.EmbeddingSpace,
		at, at,
	)
	qv.PoolStatus = q.PoolStatus
	attachPaperQuestionReadiness(&qv, q.ReviewedSvgHash, q.HasAnswerConflict, q.MathWitnessStatus, q.IsPlaceholderStem)
	return qv, nil
}

func syncPaperItemOrderTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string, ordered []sqlcgen.ListPaperQuestionsByPaperIDRow, stamp time.Time) error {
	items, err := qtx.ListPaperItemsByPaperID(ctx, paperID)
	if err != nil || len(items) == 0 {
		return err
	}
	byID := make(map[string]sqlcgen.PaperItem, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	for _, pq := range ordered {
		if it, ok := byID[pq.ID]; ok && it.OrderIndex != pq.OrderIndex {
			if err := qtx.UpdatePaperItemOrder(ctx, sqlcgen.UpdatePaperItemOrderParams{
				ID: it.ID, OrderIndex: pq.OrderIndex, UpdatedAt: stamp,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

func hasDuplicatePaperQuestionNos(rows []sqlcgen.ListPaperQuestionsByPaperIDRow) bool {
	seen := make(map[string]bool, len(rows))
	for _, r := range rows {
		nk := NormalizeQuestionNo(r.No)
		if seen[nk] {
			return true
		}
		seen[nk] = true
	}
	return false
}

// sortPaperQuestionsPreservingModules sorts single-module papers globally by natural question number.
// For multi-module papers with repeated normalized question numbers (e.g. Choice 1..3 and Fill 1..3),
// it partitions contiguous module segments whenever a normalized number repeats and sorts only within
// each module segment so modules never interleave.
func sortPaperQuestionsPreservingModules(rows []sqlcgen.ListPaperQuestionsByPaperIDRow) []sqlcgen.ListPaperQuestionsByPaperIDRow {
	ordered := append([]sqlcgen.ListPaperQuestionsByPaperIDRow(nil), rows...)
	if len(ordered) <= 1 {
		return ordered
	}
	if !hasDuplicatePaperQuestionNos(ordered) {
		sort.SliceStable(ordered, func(i, j int) bool {
			return ComparePaperQuestionNos(ordered[i].No, ordered[j].No) < 0
		})
		return ordered
	}
	segStart := 0
	seen := make(map[string]bool, len(ordered))
	for i := 0; i < len(ordered); i++ {
		nk := NormalizeQuestionNo(ordered[i].No)
		if seen[nk] {
			sort.SliceStable(ordered[segStart:i], func(a, b int) bool {
				return ComparePaperQuestionNos(ordered[segStart+a].No, ordered[segStart+b].No) < 0
			})
			segStart = i
			clear(seen)
		}
		seen[nk] = true
	}
	sort.SliceStable(ordered[segStart:], func(a, b int) bool {
		return ComparePaperQuestionNos(ordered[segStart+a].No, ordered[segStart+b].No) < 0
	})
	return ordered
}

// reindexNaturalOrderIfApplicableTx reorders paper_items in natural question-number order when applicable.
// Callers must pre-lock full-paper paper_items in COLLATE "C" order.
func reindexNaturalOrderIfApplicableTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string, stamp time.Time, saved *PaperQuestionView) error {
	all, err := qtx.ListPaperQuestionsByPaperID(ctx, paperID)
	if err != nil || len(all) <= 1 {
		return err
	}
	for _, row := range all {
		if !hasNaturalQuestionOrder(row.No) {
			return nil
		}
	}
	sorted := sortPaperQuestionsPreservingModules(all)
	anyChanged := false
	for i, row := range sorted {
		if row.OrderIndex != int32(i) {
			anyChanged = true
			sorted[i].OrderIndex = int32(i)
			if saved != nil && row.ID == saved.ID {
				saved.OrderIndex = int32(i)
			}
		}
	}
	if !anyChanged {
		return nil
	}
	return syncPaperItemOrderTx(ctx, qtx, paperID, sorted, stamp)
}
