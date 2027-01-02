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
	updatedParts := parseQuestionParts(updated.Parts)
	suppressAna := isUnverifiedAIQuestion(updated.PoolStatus, updated.AnswerSource) ||
		findUnresolvedAnalysisWarning(updated.AnalysisLatex, updatedParts) != ""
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
		if m.OwnerID != updated.OwnerID {
			if derefStr(m.QuestionResultID) == "" || !m.HasBatch || !m.StudentInClass {
				continue
			}
			if m.HasAssignment {
				if !m.AssignmentReturned {
					continue
				}
			} else if m.BatchPublished == nil || !*m.BatchPublished {
				continue
			}
		}
		if m.FigureImageKey != nil && *m.FigureImageKey != "" && *m.FigureImageKey != derefStr(updated.FigureImageKey) {
			retired[*m.FigureImageKey] = struct{}{}
		}
		nextAna := ""
		if !suppressAna {
			if m.OwnerID == updated.OwnerID {
				nextAna = updated.AnalysisLatex
			} else if m.BatchShowAnswers != nil && *m.BatchShowAnswers {
				nextAna = updated.AnalysisLatex
			}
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

type poolSyncPlan struct {
	linkedPQIDs  []string
	affectedPIDs map[string]bool
}

// prepareAndWriteOtherPoolItemsTx updates all sibling paper_items in COLLATE "C" order.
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
		if pq.QuestionID != updated.ID {
			continue
		}
		plan.linkedPQIDs = append(plan.linkedPQIDs, pq.ID)
		plan.affectedPIDs[pq.PaperID] = true
		if pq.ID == skipPQID {
			continue
		}
		if slot, ok := lockedItemByID[pq.ID]; ok {
			rMax, rOver, changed := reconcileSlotAfterErrata(updatedParts, updated.DefaultMaxScore, prevDefaultMax, slot.MaxScore, parsePartScoreOverrideMap(slot.PartScoresOverride))
			nextAt := nextUpdatedAt(stamp, slot.UpdatedAt)
			if changed {
				var overJSON []byte
				if rOver != nil {
					overJSON = mustJSON(rOver)
				}
				if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
					ID: slot.ID, PaperID: slot.PaperID, QuestionID: slot.QuestionID, OwnerID: slot.OwnerID,
					OrderIndex: slot.OrderIndex, No: slot.No, MaxScore: rMax,
					PartScoresOverride: overJSON, RubricOverride: slot.RubricOverride,
					CreatedAt: slot.CreatedAt, UpdatedAt: nextAt,
				}); err != nil {
					return nil, err
				}
			} else {
				if err := qtx.TouchPaperItemUpdatedAt(ctx, sqlcgen.TouchPaperItemUpdatedAtParams{
					ID: slot.ID, UpdatedAt: nextAt,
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
	}
	return plan, nil
}
