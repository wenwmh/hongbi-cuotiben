package pool

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakesync"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type errataSyncParams struct {
	Updated              PoolQuestionView
	HasAnswerConflict    bool
	MathWitnessStatus    string
	IsPlaceholderStem    bool
	PartsRaw             []byte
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

	// Sync linked non-divergent mistakes via mistakesync kernel (table #12 LAST).
	if err := s.syncLinkedMistakesTx(ctx, tx, p, linkedSlotIDs); err != nil {
		return err
	}

	// Prune stale spatial_regions whose crop key no longer matches.
	targets := append([]string{p.Updated.ID}, linkedSlotIDs...)
	return db.PruneStaleSpatialRegions(ctx, tx, p.Updated.ID, targets, "")
}

func (s *Service) syncLinkedMistakesTx(
	ctx context.Context, tx pgx.Tx, p errataSyncParams, linkedPQIDs []string,
) error {
	partsRaw := p.PartsRaw
	if len(partsRaw) == 0 && len(p.Updated.Parts) > 0 {
		partsRaw = marshalJSONArray(p.Updated.Parts)
	}
	retiredKeys, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx, mistakesync.SyncQuestionParams{
		Mode:                     mistakesync.ModeFull,
		QuestionID:               p.Updated.ID,
		TeacherOwnerID:           p.Updated.OwnerID,
		AffectedPaperQuestionIDs: linkedPQIDs,
		PoolStatus:               p.Updated.PoolStatus,
		AnswerSource:             p.Updated.AnswerSource,
		HasAnswerConflict:        p.HasAnswerConflict,
		MathWitnessStatus:        p.MathWitnessStatus,
		IsPlaceholderStem:        p.IsPlaceholderStem,
		StemLatex:                p.Updated.StemLatex,
		AnalysisLatex:            p.Updated.AnalysisLatex,
		PartsJSON:                partsRaw,
		NormalizedText:           p.Updated.NormalizedText,
		FigureKind:               p.Updated.FigureKind,
		FigureSvg:                p.Updated.FigureSvg,
		FigureImageKey:           p.Updated.FigureImageKey,
		FigureMode:               p.Updated.FigureMode,
		AutoLocalEmbed:           p.AutoLocalEmbed,
		ComputeEmbed: func(seed string) (string, string) {
			return FormatVectorLiteral(LocalTextEmbedding1536(seed)), LocalEmbeddingSpace
		},
		Now: p.Stamp,
	})
	if err != nil {
		return err
	}
	for _, k := range retiredKeys {
		p.RetiredKeys[k] = struct{}{}
	}
	return nil
}
