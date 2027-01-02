package papers

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakesync"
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
	ctx context.Context, tx pgx.Tx,
	updated sqlcgen.UpsertQuestionRow, linkedPQIDs []string,
	stamp time.Time, retired map[string]struct{}, autoLocalEmbed bool,
) error {
	retiredKeys, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx, mistakesync.SyncQuestionParams{
		Mode:                     mistakesync.ModeFull,
		QuestionID:               updated.ID,
		TeacherOwnerID:           updated.OwnerID,
		AffectedPaperQuestionIDs: linkedPQIDs,
		PoolStatus:               updated.PoolStatus,
		AnswerSource:             updated.AnswerSource,
		HasAnswerConflict:        updated.HasAnswerConflict,
		MathWitnessStatus:        updated.MathWitnessStatus,
		IsPlaceholderStem:        updated.IsPlaceholderStem,
		StemLatex:                updated.StemLatex,
		AnalysisLatex:            updated.AnalysisLatex,
		PartsJSON:                updated.Parts,
		NormalizedText:           updated.NormalizedText,
		FigureKind:               updated.FigureKind,
		FigureSvg:                updated.FigureSvg,
		FigureImageKey:           updated.FigureImageKey,
		FigureMode:               updated.FigureMode,
		AutoLocalEmbed:           autoLocalEmbed,
		ComputeEmbed: func(seed string) (string, string) {
			return LocalTextEmbeddingVectorLiteral(seed), LocalEmbeddingSpace
		},
		Now: stamp,
	})
	if err != nil {
		return err
	}
	for _, k := range retiredKeys {
		retired[k] = struct{}{}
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
