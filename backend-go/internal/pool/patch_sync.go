package pool

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type errataSyncParams struct {
	Updated              PoolQuestionView
	PreviousDefaultMax   float64
	TextChanged          bool
	NextEmbedLit         string
	NextEmbedSpace       string
	AutoLocalEmbed       bool
	Stamp                time.Time
	LockedPapers         map[string]sqlcgen.LockPaperByIDRow
	RetiredKeys          map[string]struct{}
	DiagramSpecRaw       []byte
	RubricRaw            []byte
	KnowledgePointsRaw   []byte
	OptionsJSONRaw       []byte
	StructuredOptionsRaw []byte
}

func (s *Service) syncPoolQuestionToPapersAndMistakes(
	ctx context.Context, tx pgx.Tx, qtx *sqlcgen.Queries, p errataSyncParams,
) error {
	linkedItems, err := qtx.LockPaperItemsByQuestionID(ctx, p.Updated.ID)
	if err != nil {
		return err
	}

	affectedPapers := make(map[string]struct{})
	linkedSlotIDs := make([]string, 0, len(linkedItems))
	for _, slot := range linkedItems {
		linkedSlotIDs = append(linkedSlotIDs, slot.ID)
		affectedPapers[slot.PaperID] = struct{}{}

		slotOverride := parsePartScoresOverrideJSON(slot.PartScoresOverride)
		reMax, reOverride, changed := ReconcileSlotAfterErrata(
			p.Updated.Parts, p.Updated.DefaultMaxScore, p.PreviousDefaultMax, slot.MaxScore, slotOverride,
		)
		slotUpdatedAt := nextUpdatedAt(s.nowFn, slot.UpdatedAt, p.Stamp)
		if changed {
			if err := qtx.UpdatePaperItemScores(ctx, sqlcgen.UpdatePaperItemScoresParams{
				ID:                 slot.ID,
				MaxScore:           reMax,
				PartScoresOverride: marshalOptionalJSON(reOverride),
				UpdatedAt:          slotUpdatedAt,
			}); err != nil {
				return err
			}
		} else {
			if err := qtx.TouchPaperItemUpdatedAt(ctx, sqlcgen.TouchPaperItemUpdatedAtParams{
				ID:        slot.ID,
				UpdatedAt: slotUpdatedAt,
			}); err != nil {
				return err
			}
		}
	}

	// Write monotonic updatedAt to every affected paper in COLLATE "C" order.
	paperIDs := make([]string, 0, len(affectedPapers))
	for pid := range affectedPapers {
		paperIDs = append(paperIDs, pid)
	}
	for _, pid := range sortedUnique(paperIDs) {
		paperRow, ok := p.LockedPapers[pid]
		if !ok {
			continue
		}
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID:        pid,
			UpdatedAt: nextUpdatedAt(s.nowFn, paperRow.UpdatedAt, p.Stamp),
		}); err != nil {
			return err
		}
	}

	// Sync linked non-divergent mistakes in COLLATE "C" order, guarding student showAnswers.
	if err := s.syncLinkedMistakesTx(ctx, qtx, p, linkedSlotIDs); err != nil {
		return err
	}

	// Prune stale spatial_regions whose crop key no longer matches.
	targets := append([]string{p.Updated.ID}, linkedSlotIDs...)
	return db.PruneStaleSpatialRegions(ctx, tx, p.Updated.ID, targets, "")
}

func (s *Service) syncLinkedMistakesTx(
	ctx context.Context, qtx *sqlcgen.Queries, p errataSyncParams, linkedPQIDs []string,
) error {
	rows, err := qtx.LockLinkedMistakesForSync(ctx, sqlcgen.LockLinkedMistakesForSyncParams{
		Column1: p.Updated.ID,
		Column2: linkedPQIDs,
	})
	if err != nil {
		return err
	}
	linkedSlotSet := make(map[string]struct{}, len(linkedPQIDs))
	for _, id := range linkedPQIDs {
		linkedSlotSet[id] = struct{}{}
	}
	qid := p.Updated.ID

	suppressAnalysis := isUnverifiedAIQuestion(p.Updated.PoolStatus, p.Updated.AnswerSource) ||
		findUnresolvedAnalysisWarning(p.Updated.AnalysisLatex, p.Updated.Parts) != ""
	for _, m := range rows {
		// Historical conflict guard matching apps/api/src/linked-mistakes.ts.
		histID := derefStr(m.ResultQuestionID)
		if histID == "" {
			histID = derefStr(m.QuestionID)
		}
		if histID != "" {
			if histID != qid {
				continue
			}
		} else if pqID := derefStr(m.PaperQuestionID); pqID == "" {
			continue
		} else if _, ok := linkedSlotSet[pqID]; !ok {
			continue
		}
		if m.OwnerID != p.Updated.OwnerID {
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

		if m.FigureImageKey != nil && *m.FigureImageKey != "" && derefStr(p.Updated.FigureImageKey) != *m.FigureImageKey {
			p.RetiredKeys[*m.FigureImageKey] = struct{}{}
		}

		nextAnalysis := ""
		if !suppressAnalysis {
			if m.OwnerID == p.Updated.OwnerID {
				nextAnalysis = p.Updated.AnalysisLatex
			} else if m.BatchShowAnswers != nil && *m.BatchShowAnswers {
				nextAnalysis = p.Updated.AnalysisLatex
			}
		}

		mUpdatedAt := nextUpdatedAt(s.nowFn, m.UpdatedAt, p.Stamp)
		if m.NormalizedText == p.Updated.NormalizedText {
			if err := qtx.UpdateMistakeSyncPreserveEmbed(ctx, sqlcgen.UpdateMistakeSyncPreserveEmbedParams{
				ID: m.ID, QuestionID: &qid, StemLatex: p.Updated.StemLatex, AnalysisLatex: nextAnalysis,
				FigureSvg: p.Updated.FigureSvg, FigureImageKey: p.Updated.FigureImageKey,
				FigureMode: p.Updated.FigureMode, NormalizedText: p.Updated.NormalizedText, UpdatedAt: mUpdatedAt,
			}); err != nil {
				return err
			}
			continue
		}

		embLit, embSpace := "", ""
		if m.OwnerID == p.Updated.OwnerID && p.AutoLocalEmbed {
			seed := p.Updated.NormalizedText
			if seed == "" {
				seed = p.Updated.StemLatex
			}
			embLit = FormatVectorLiteral(LocalTextEmbedding1536(seed))
			embSpace = LocalEmbeddingSpace
		}
		if err := qtx.UpdateMistakeSyncWithEmbed(ctx, sqlcgen.UpdateMistakeSyncWithEmbedParams{
			ID: m.ID, QuestionID: &qid, StemLatex: p.Updated.StemLatex, AnalysisLatex: nextAnalysis,
			FigureSvg: p.Updated.FigureSvg, FigureImageKey: p.Updated.FigureImageKey,
			FigureMode: p.Updated.FigureMode, NormalizedText: p.Updated.NormalizedText,
			Column9: embLit, EmbeddingSpace: embSpace, UpdatedAt: mUpdatedAt,
		}); err != nil {
			return err
		}
	}
	return nil
}
