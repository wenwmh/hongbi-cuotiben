package papers

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func lockPapersAndQuestionTx(ctx context.Context, qtx *sqlcgen.Queries, questionID string, extraPaperIDs []string) (*sqlcgen.LockQuestionsByIDsRow, map[string]sqlcgen.Paper, error) {
	linked, err := qtx.ListLinkedPaperIDsForQuestion(ctx, questionID)
	if err != nil {
		return nil, nil, err
	}
	allPIDs := uniqueNonEmptySorted(append(append([]string(nil), extraPaperIDs...), linked...))
	lockedPapers := make(map[string]sqlcgen.Paper, len(allPIDs))
	if len(allPIDs) > 0 {
		rows, err := qtx.LockPapersByIDs(ctx, allPIDs)
		if err != nil {
			return nil, nil, err
		}
		for _, p := range rows {
			lockedPapers[p.ID] = p
		}
	}
	qs, err := qtx.LockQuestionsByIDs(ctx, []string{questionID})
	if err != nil {
		return nil, nil, err
	}
	if len(qs) == 0 {
		return nil, lockedPapers, nil
	}
	postLinked, err := qtx.ListLinkedPaperIDsForQuestion(ctx, questionID)
	if err != nil {
		return nil, nil, err
	}
	for _, pid := range postLinked {
		if _, ok := lockedPapers[pid]; !ok {
			return nil, nil, errLockOrderRetry
		}
	}
	return &qs[0], lockedPapers, nil
}

func syncLinkedMistakesTx(
	ctx context.Context, qtx *sqlcgen.Queries,
	updated sqlcgen.UpsertQuestionRow, linkedPQIDs []string,
	stamp time.Time, retired map[string]struct{}, autoLocalEmbed bool,
) error {
	rows, err := qtx.LockLinkedMistakes(ctx, sqlcgen.LockLinkedMistakesParams{
		Column1: updated.ID,
		Column2: linkedPQIDs,
	})
	if err != nil {
		return err
	}
	pqSet := make(map[string]bool, len(linkedPQIDs))
	for _, id := range linkedPQIDs {
		pqSet[id] = true
	}
	for _, m := range rows {
		histID := derefStr(m.ResultQuestionID)
		if histID == "" {
			histID = derefStr(m.QuestionID)
		}
		if histID != "" {
			if histID != updated.ID {
				continue
			}
		} else if !pqSet[derefStr(m.PaperQuestionID)] {
			continue
		}
		if m.FigureImageKey != nil && *m.FigureImageKey != "" && *m.FigureImageKey != derefStr(updated.FigureImageKey) {
			retired[*m.FigureImageKey] = struct{}{}
		}
		nextAna := ""
		if m.OwnerID == updated.OwnerID {
			nextAna = updated.AnalysisLatex
		} else if m.BatchPublished != nil && *m.BatchPublished && m.BatchShowAnswers != nil && *m.BatchShowAnswers {
			nextAna = updated.AnalysisLatex
		}
		textUnchanged := m.NormalizedText == updated.NormalizedText
		embVec, embSpace := "", ""
		if !textUnchanged && m.OwnerID == updated.OwnerID && autoLocalEmbed {
			embVec = LocalTextEmbeddingVectorLiteral(updated.NormalizedText)
			embSpace = LocalEmbeddingSpace
		}
		qID := updated.ID
		if err := qtx.UpdateLinkedMistakeContent(ctx, sqlcgen.UpdateLinkedMistakeContentParams{
			ID: m.ID, QuestionID: &qID, StemLatex: updated.StemLatex, AnalysisLatex: nextAna,
			FigureSvg: updated.FigureSvg, FigureImageKey: updated.FigureImageKey, FigureMode: updated.FigureMode,
			NormalizedText: updated.NormalizedText, Column9: textUnchanged, Column10: embVec,
			EmbeddingSpace: embSpace, UpdatedAt: nextUpdatedAt(stamp, m.UpdatedAt),
		}); err != nil {
			return err
		}
	}
	return nil
}

type poolSyncSlot struct {
	pq        sqlcgen.LockPaperQuestionsByIDsRow
	effMax    float64
	effParts  []QuestionPart
	effRubric []byte
}

type poolSyncPlan struct {
	slots        []poolSyncSlot
	linkedPQIDs  []string
	affectedPIDs map[string]bool
}

// prepareAndWriteOtherPoolItemsTx updates all sibling paper_items (table 6) in COLLATE "C" order
// BEFORE any paper_questions (table 7) writes occur.
func prepareAndWriteOtherPoolItemsTx(
	ctx context.Context, qtx *sqlcgen.Queries,
	updated sqlcgen.UpsertQuestionRow, prevDefaultMax float64,
	lockedItemByID map[string]sqlcgen.PaperItem,
	lockedPQs []sqlcgen.LockPaperQuestionsByIDsRow,
	stamp time.Time, retired map[string]struct{}, skipPQID string,
) (*poolSyncPlan, error) {
	updatedParts := parseQuestionParts(updated.Parts)
	updatedOpts := parseStructuredOptions(updated.StructuredOptions)
	keptKeys := make(map[string]bool)
	for _, k := range collectFigureKeys(updated.FigureImageKey, updatedOpts, updatedParts) {
		keptKeys[k] = true
	}

	plan := &poolSyncPlan{
		affectedPIDs: make(map[string]bool),
	}
	for _, pq := range lockedPQs {
		if derefStr(pq.QuestionID) != updated.ID {
			continue
		}
		plan.linkedPQIDs = append(plan.linkedPQIDs, pq.ID)
		plan.affectedPIDs[pq.PaperID] = true
		if pq.ID == skipPQID {
			continue
		}
		effMax := pq.MaxScore
		var effOverride map[string]float64
		effRubric := updated.Rubric
		if slot, ok := lockedItemByID[pq.ID]; ok {
			rMax, rOver, changed := reconcileSlotAfterErrata(updatedParts, updated.DefaultMaxScore, prevDefaultMax, slot.MaxScore, parsePartScoreOverrideMap(slot.PartScoresOverride))
			effMax, effOverride = rMax, rOver
			if hasNonNullJSON(slot.RubricOverride) {
				effRubric = slot.RubricOverride
			}
			if changed {
				var overJSON []byte
				if rOver != nil {
					overJSON = mustJSON(rOver)
				}
				if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
					ID: slot.ID, PaperID: slot.PaperID, QuestionID: slot.QuestionID, OwnerID: slot.OwnerID,
					OrderIndex: slot.OrderIndex, No: slot.No, MaxScore: rMax,
					PartScoresOverride: overJSON, RubricOverride: slot.RubricOverride,
					CreatedAt: slot.CreatedAt, UpdatedAt: nextUpdatedAt(stamp, slot.UpdatedAt),
				}); err != nil {
					return nil, err
				}
			}
		}
		for _, k := range collectFigureKeys(pq.FigureImageKey, parseStructuredOptions(pq.StructuredOptions), parseQuestionParts(pq.Parts)) {
			if !keptKeys[k] {
				retired[k] = struct{}{}
			}
		}
		plan.slots = append(plan.slots, poolSyncSlot{
			pq:        pq,
			effMax:    effMax,
			effParts:  applyPartScoresOverride(updatedParts, effOverride),
			effRubric: effRubric,
		})
	}
	return plan, nil
}

func writeOtherPoolQuestionsTx(
	ctx context.Context, qtx *sqlcgen.Queries,
	updated sqlcgen.UpsertQuestionRow, plan *poolSyncPlan,
	stamp time.Time, autoLocalEmbed bool,
) error {
	for _, sl := range plan.slots {
		pq := sl.pq
		textUnchanged := pq.NormalizedText == updated.NormalizedText
		embVec, embSpace := "", ""
		if !textUnchanged && autoLocalEmbed {
			embVec = LocalTextEmbeddingVectorLiteral(updated.NormalizedText)
			embSpace = LocalEmbeddingSpace
		}
		if _, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: pq.ID, PaperID: pq.PaperID, OwnerID: pq.OwnerID, QuestionID: pq.QuestionID,
			OrderIndex: pq.OrderIndex, No: pq.No, Kind: updated.Kind, MaxScore: sl.effMax,
			StemLatex: updated.StemLatex, OptionsJson: updated.OptionsJson, StructuredOptions: updated.StructuredOptions,
			OptionLayout: updated.OptionLayout, Parts: mustJSON(sl.effParts), AnswerLatex: updated.AnswerLatex,
			AnalysisLatex: updated.AnalysisLatex, AnswerSource: updated.AnswerSource, FigureKind: updated.FigureKind,
			DiagramSpec: updated.DiagramSpec, FigureSvg: updated.FigureSvg, FigureTikz: updated.FigureTikz,
			FigureCaption: updated.FigureCaption, FigureImageKey: updated.FigureImageKey, FigureMode: updated.FigureMode,
			KnowledgePoints: updated.KnowledgePoints, Rubric: sl.effRubric, NormalizedText: updated.NormalizedText,
			Column27: embVec, EmbeddingSpace: embSpace, CreatedAt: pq.CreatedAt,
			UpdatedAt: nextUpdatedAt(stamp, pq.UpdatedAt), Column31: textUnchanged,
		}); err != nil {
			return err
		}
	}
	return nil
}
