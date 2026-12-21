package figures

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

// syncLinkedMistakesTx locks and updates linked mistakes in strict COLLATE "C" order,
// protecting forked question variants (matching apps/api/src/linked-mistakes.ts) and
// preserving existing figure_svg on stem recrop (matching apps/api/src/papers.ts:2249-2257).
func syncLinkedMistakesTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	preQID string,
	affectedPQIDs []string,
	req figureMutationReq,
	stamp time.Time,
	addRetired func(*string),
) error {
	linkedMistakes, err := qtx.LockLinkedMistakes(ctx, sqlcgen.LockLinkedMistakesParams{
		Column1: preQID,
		Column2: affectedPQIDs,
	})
	if err != nil {
		return err
	}
	for _, m := range linkedMistakes {
		historicalID := derefTrim(m.ResultQuestionID)
		if historicalID == "" {
			historicalID = derefTrim(m.QuestionID)
		}
		if historicalID != "" && historicalID != preQID {
			continue
		}
		mStamp := nextUpdatedAt(m.UpdatedAt, stamp)
		switch {
		case req.Mode == modeRecropStem:
			addRetired(m.FigureImageKey)
			nextKey := req.NextKey
			if err := qtx.UpdateMistakeFigureFields(ctx, sqlcgen.UpdateMistakeFigureFieldsParams{
				ID:             m.ID,
				Column2:        preQID,
				FigureImageKey: &nextKey,
				FigureSvg:      m.FigureSvg,
				FigureMode:     "image",
				UpdatedAt:      mStamp,
			}); err != nil {
				return err
			}
		case req.Mode == modeClearStem || (req.Mode == modeRecropOption && req.ClearStemFigure):
			addRetired(m.FigureImageKey)
			if err := qtx.UpdateMistakeFigureFields(ctx, sqlcgen.UpdateMistakeFigureFieldsParams{
				ID:             m.ID,
				Column2:        preQID,
				FigureImageKey: nil,
				FigureSvg:      nil,
				FigureMode:     "auto",
				UpdatedAt:      mStamp,
			}); err != nil {
				return err
			}
		default:
			if err := qtx.TouchMistakeUpdatedAt(ctx, sqlcgen.TouchMistakeUpdatedAtParams{
				ID:        m.ID,
				Column2:   preQID,
				UpdatedAt: mStamp,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}
