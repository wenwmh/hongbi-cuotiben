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
	effParts := applyPartScoresOverride(parseQuestionParts(q.Parts), override)
	pq, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &q.ID,
		OrderIndex: orderIdx, No: no, Kind: q.Kind, MaxScore: maxScore,
		StemLatex: q.StemLatex, OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
		OptionLayout: q.OptionLayout, Parts: mustJSON(effParts), AnswerLatex: q.AnswerLatex,
		AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource, FigureKind: q.FigureKind,
		DiagramSpec: q.DiagramSpec, FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz,
		FigureCaption: q.FigureCaption, FigureImageKey: figKey, FigureMode: q.FigureMode,
		KnowledgePoints: q.KnowledgePoints, Rubric: q.Rubric, NormalizedText: q.NormalizedText,
		Column27: "", EmbeddingSpace: q.EmbeddingSpace, CreatedAt: at, UpdatedAt: at, Column31: false,
	})
	if err != nil {
		return PaperQuestionView{}, err
	}
	return rowToPQView(pq), nil
}

func writeSlotFromUpsertedTx(
	ctx context.Context, qtx *sqlcgen.Queries, paperID, ownerID string,
	q sqlcgen.UpsertQuestionRow, no string, orderIdx int32, maxScore float64,
	override map[string]float64, figKey *string, embVec string, at time.Time,
) (PaperQuestionView, error) {
	slotID := uuid.NewString()
	if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
		ID: slotID, PaperID: paperID, QuestionID: q.ID, OwnerID: ownerID,
		OrderIndex: orderIdx, No: no, MaxScore: maxScore, CreatedAt: at, UpdatedAt: at,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	effParts := parseQuestionParts(q.Parts)
	pq, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &q.ID,
		OrderIndex: orderIdx, No: no, Kind: q.Kind, MaxScore: maxScore,
		StemLatex: q.StemLatex, OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
		OptionLayout: q.OptionLayout, Parts: mustJSON(effParts), AnswerLatex: q.AnswerLatex,
		AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource, FigureKind: q.FigureKind,
		DiagramSpec: q.DiagramSpec, FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz,
		FigureCaption: q.FigureCaption, FigureImageKey: figKey, FigureMode: q.FigureMode,
		KnowledgePoints: q.KnowledgePoints, Rubric: q.Rubric, NormalizedText: q.NormalizedText,
		Column27: embVec, EmbeddingSpace: q.EmbeddingSpace, CreatedAt: at, UpdatedAt: at, Column31: false,
	})
	if err != nil {
		return PaperQuestionView{}, err
	}
	return rowToPQView(pq), nil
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

// reindexNaturalOrderIfApplicableTx updates paper_items (table 6) BEFORE paper_questions (table 7).
// Callers must pre-lock full-paper paper_items and paper_questions in COLLATE "C" order.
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
	sorted := append([]sqlcgen.ListPaperQuestionsByPaperIDRow(nil), all...)
	sort.SliceStable(sorted, func(i, j int) bool {
		return ComparePaperQuestionNos(sorted[i].No, sorted[j].No) < 0
	})
	changed := make([]bool, len(sorted))
	anyChanged := false
	for i, row := range sorted {
		if row.OrderIndex != int32(i) {
			changed[i] = true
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
	if err := syncPaperItemOrderTx(ctx, qtx, paperID, sorted, stamp); err != nil {
		return err
	}
	for i, row := range sorted {
		if changed[i] {
			if err := qtx.UpdatePaperQuestionOrder(ctx, sqlcgen.UpdatePaperQuestionOrderParams{
				ID: row.ID, OrderIndex: row.OrderIndex, UpdatedAt: stamp,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}
