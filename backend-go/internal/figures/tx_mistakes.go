package figures

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakesync"
)

// syncLinkedMistakesTx delegates linked mistake synchronization to the single
// transactional write kernel (mistakesync.SyncLinkedQuestionMistakesTx), ensuring
// strict COLLATE "C" locking, fork isolation, VectorOnly/show_answers/membership/
// returned-assignment guards, and unverified AI analysis scrubbing.
func syncLinkedMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	updatedPQ sqlcgen.GetPaperQuestionViewRowRow,
	affectedPQIDs []string,
	req figureMutationReq,
	stamp time.Time,
	addRetired func(*string),
) error {
	mode := mistakesync.ModeTouchOnly
	var figKey *string
	figMode := updatedPQ.FigureMode
	switch {
	case req.Mode == modeRecropStem:
		mode = mistakesync.ModeRecropStem
		k := req.NextKey
		figKey = &k
		figMode = "image"
	case req.Mode == modeClearStem || (req.Mode == modeRecropOption && req.ClearStemFigure):
		mode = mistakesync.ModeClearStem
		figMode = "auto"
	}
	retired, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx, mistakesync.SyncQuestionParams{
		Mode:                     mode,
		QuestionID:               updatedPQ.QuestionID,
		TeacherOwnerID:           updatedPQ.OwnerID,
		AffectedPaperQuestionIDs: affectedPQIDs,
		PoolStatus:               updatedPQ.PoolStatus,
		AnswerSource:             updatedPQ.AnswerSource,
		HasAnswerConflict:        updatedPQ.HasAnswerConflict,
		MathWitnessStatus:        updatedPQ.MathWitnessStatus,
		IsPlaceholderStem:        updatedPQ.IsPlaceholderStem,
		StemLatex:                updatedPQ.StemLatex,
		AnalysisLatex:            updatedPQ.AnalysisLatex,
		PartsJSON:                updatedPQ.Parts,
		NormalizedText:           updatedPQ.NormalizedText,
		FigureKind:               updatedPQ.FigureKind,
		FigureSvg:                updatedPQ.FigureSvg,
		FigureImageKey:           figKey,
		FigureMode:               figMode,
		Now:                      stamp,
	})
	if err != nil {
		return err
	}
	for _, k := range retired {
		kc := k
		addRetired(&kc)
	}
	return nil
}
