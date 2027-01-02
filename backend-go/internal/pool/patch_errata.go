package pool

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func (s *Service) execErrataTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.LockQuestionByIDRow,
	liveOpts []StructuredOption,
	liveParts []QuestionPart,
	lockedPapers map[string]sqlcgen.LockPaperByIDRow,
	nextPoolStatus, nextSubject, nextKind string,
	nextDefaultMax float64,
	norm normalizedQuestionContent,
	nextAns, nextAna, nextAnsSrc, nextFigKind string,
	nextDiagSpec []byte,
	nextFigTikz, nextFigCaption, nextFigKey *string,
	nextFigMode string,
	optJSONRaw, structOptsRaw, partsRaw, kpRaw, rubricRaw []byte,
	textChanged, fpChanged, autoLocalEmbed bool,
	nextEmbedLit, nextEmbedSpace string,
	stamp time.Time, classification classificationInput, trust patchTrustState,
) (patchTxOutcome, error) {
	retired := make(map[string]struct{})
	keptSet := make(map[string]struct{})
	for _, k := range collectQuestionFigureKeys(nextFigKey, norm.StructuredOptions, norm.Parts) {
		keptSet[k] = struct{}{}
	}
	for _, prevKey := range collectQuestionFigureKeys(live.FigureImageKey, liveOpts, liveParts) {
		if _, ok := keptSet[prevKey]; !ok {
			retired[prevKey] = struct{}{}
		}
	}

	var updatedView PoolQuestionView
	if !textChanged {
		row, err := qtx.UpdateQuestionPreserveEmbedding(ctx, sqlcgen.UpdateQuestionPreserveEmbeddingParams{
			ID: live.ID, PoolStatus: nextPoolStatus, Subject: nextSubject, Kind: nextKind, DefaultMaxScore: nextDefaultMax,
			StemLatex: norm.StemLatex, OptionsJson: optJSONRaw, StructuredOptions: structOptsRaw,
			OptionLayout: norm.OptionLayout, Parts: partsRaw, AnswerLatex: nextAns, AnalysisLatex: nextAna,
			AnswerSource: nextAnsSrc, FigureKind: nextFigKind, DiagramSpec: nextDiagSpec, FigureSvg: norm.FigureSvg,
			FigureTikz: nextFigTikz, FigureCaption: nextFigCaption, FigureImageKey: nextFigKey, FigureMode: nextFigMode,
			KnowledgePoints: kpRaw, Rubric: rubricRaw, ContentFingerprint: norm.ContentFingerprint,
			NormalizedText: norm.NormalizedText, UpdatedAt: stamp,
			HasAnswerConflict: trust.hasAnswerConflict, Column27: trust.mathWitnessStatus,
			IsPlaceholderStem: trust.isPlaceholderStem,
		})
		if err != nil {
			return patchTxOutcome{}, err
		}
		updatedView = buildPoolQuestionView(poolQuestionRowFields{
			ID: row.ID, OwnerID: row.OwnerID, PoolStatus: row.PoolStatus, Subject: row.Subject, Kind: row.Kind,
			DefaultMaxScore: row.DefaultMaxScore, StemLatex: row.StemLatex, OptionsJson: row.OptionsJson,
			StructuredOptions: row.StructuredOptions, OptionLayout: row.OptionLayout, Parts: row.Parts,
			AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource,
			FigureKind: row.FigureKind, DiagramSpec: row.DiagramSpec, FigureSvg: row.FigureSvg,
			FigureTikz: row.FigureTikz, FigureCaption: row.FigureCaption, FigureImageKey: row.FigureImageKey,
			FigureMode: row.FigureMode, KnowledgePoints: row.KnowledgePoints, Rubric: row.Rubric,
			ContentFingerprint: row.ContentFingerprint, VariantOfID: row.VariantOfID, UsageCount: row.UsageCount,
			NormalizedText: row.NormalizedText, HasEmbedding: row.HasEmbedding, EmbeddingSpace: row.EmbeddingSpace,
			CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		}, 0, false)
	} else {
		row, err := qtx.UpdateQuestionWithEmbedding(ctx, sqlcgen.UpdateQuestionWithEmbeddingParams{
			ID: live.ID, PoolStatus: nextPoolStatus, Subject: nextSubject, Kind: nextKind, DefaultMaxScore: nextDefaultMax,
			StemLatex: norm.StemLatex, OptionsJson: optJSONRaw, StructuredOptions: structOptsRaw,
			OptionLayout: norm.OptionLayout, Parts: partsRaw, AnswerLatex: nextAns, AnalysisLatex: nextAna,
			AnswerSource: nextAnsSrc, FigureKind: nextFigKind, DiagramSpec: nextDiagSpec, FigureSvg: norm.FigureSvg,
			FigureTikz: nextFigTikz, FigureCaption: nextFigCaption, FigureImageKey: nextFigKey, FigureMode: nextFigMode,
			KnowledgePoints: kpRaw, Rubric: rubricRaw, ContentFingerprint: norm.ContentFingerprint,
			NormalizedText: norm.NormalizedText, Column25: nextEmbedLit, EmbeddingSpace: nextEmbedSpace, UpdatedAt: stamp,
			HasAnswerConflict: trust.hasAnswerConflict, Column29: trust.mathWitnessStatus,
			IsPlaceholderStem: trust.isPlaceholderStem,
		})
		if err != nil {
			return patchTxOutcome{}, err
		}
		updatedView = buildPoolQuestionView(poolQuestionRowFields{
			ID: row.ID, OwnerID: row.OwnerID, PoolStatus: row.PoolStatus, Subject: row.Subject, Kind: row.Kind,
			DefaultMaxScore: row.DefaultMaxScore, StemLatex: row.StemLatex, OptionsJson: row.OptionsJson,
			StructuredOptions: row.StructuredOptions, OptionLayout: row.OptionLayout, Parts: row.Parts,
			AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource,
			FigureKind: row.FigureKind, DiagramSpec: row.DiagramSpec, FigureSvg: row.FigureSvg,
			FigureTikz: row.FigureTikz, FigureCaption: row.FigureCaption, FigureImageKey: row.FigureImageKey,
			FigureMode: row.FigureMode, KnowledgePoints: row.KnowledgePoints, Rubric: row.Rubric,
			ContentFingerprint: row.ContentFingerprint, VariantOfID: row.VariantOfID, UsageCount: row.UsageCount,
			NormalizedText: row.NormalizedText, HasEmbedding: row.HasEmbedding, EmbeddingSpace: row.EmbeddingSpace,
			CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		}, 0, false)
	}

	if err := s.syncPoolQuestionToPapersAndMistakes(ctx, tx, qtx, errataSyncParams{
		Updated: updatedView, HasAnswerConflict: trust.hasAnswerConflict,
		MathWitnessStatus: trust.mathWitnessStatus, IsPlaceholderStem: trust.isPlaceholderStem, PartsRaw: partsRaw,
		PreviousDefaultMax: live.DefaultMaxScore, TextChanged: textChanged,
		NextEmbedLit: nextEmbedLit, NextEmbedSpace: nextEmbedSpace, AutoLocalEmbed: autoLocalEmbed,
		Stamp: stamp, LockedPapers: lockedPapers, RetiredKeys: retired, DiagramSpecRaw: nextDiagSpec,
		RubricRaw: rubricRaw, KnowledgePointsRaw: kpRaw, OptionsJSONRaw: optJSONRaw, StructuredOptionsRaw: structOptsRaw,
	}); err != nil {
		return patchTxOutcome{}, err
	}

	if textChanged || fpChanged {
		if err := s.enqueueIndexVectorsTx(ctx, tx, live.OwnerID, []string{live.ID}); err != nil {
			return patchTxOutcome{}, err
		}
	}
	if err := classification.save(ctx, tx, live.ID, live.ID, nil); err != nil {
		return patchTxOutcome{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return patchTxOutcome{}, err
	}

	retiredList := make([]string, 0, len(retired))
	for k := range retired {
		retiredList = append(retiredList, k)
	}
	return patchTxOutcome{Question: updatedView, Forked: false, RetiredKeys: retiredList}, nil
}
