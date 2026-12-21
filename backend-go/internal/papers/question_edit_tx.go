package papers

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type editWriteArgs struct {
	mode           string
	pid            string
	livePaper      sqlcgen.Paper
	lockedPapers   map[string]sqlcgen.Paper
	old            sqlcgen.LockPaperQuestionsByIDsRow
	existingItem   *sqlcgen.PaperItem
	livePoolQ      *sqlcgen.LockQuestionsByIDsRow
	nextNo         string
	nextKind       string
	nextSlotMax    float64
	nextPoolDefMax float64
	nextSlotOver   map[string]float64
	normStem       string
	normJSON       []string
	normStruct     []StructuredOption
	normLayout     string
	nextPoolParts  []QuestionPart
	nextAns        string
	nextAna        string
	nextAnsSrc     string
	nextFigKind    string
	nextDiagram    []byte
	cleanSvg       *string
	nextTikz       *string
	nextCap        *string
	baseFigKey     *string
	nextFigMode    string
	nextKP         []string
	nextRubric     []RubricItem
	fp             string
	normText       string
	textUnchanged  bool
	embVec         string
	embSpace       string
	stamp          time.Time
	autoEmbed      bool
	retired        map[string]struct{}
}

func applyQuestionEditWriteTx(ctx context.Context, qtx *sqlcgen.Queries, a editWriteArgs) (sqlcgen.UpsertPaperQuestionRow, []string, error) {
	var savedRow sqlcgen.UpsertPaperQuestionRow
	var indexQIDs []string
	if a.mode == "fork_variant" {
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: []string{a.old.ID}, Column2: []string{a.old.ID},
		})
		if err != nil {
			return savedRow, nil, err
		}
		if hist.HasResults || hist.HasMistakes {
			return savedRow, nil, errConflict("该位置已关联答卷或错题，无法替换原题。请在题库另存为独立变式，保留原卷，再用变式新建试卷。")
		}
		var variantOf *string
		poolStatus := "verified"
		if a.livePoolQ != nil {
			idCopy := a.livePoolQ.ID
			variantOf = &idCopy
			poolStatus = a.livePoolQ.PoolStatus
		} else if a.livePaper.SourceKind == "draft" {
			poolStatus = "candidate"
		}
		newPool, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: uuid.NewString(), OwnerID: a.livePaper.OwnerID, PoolStatus: poolStatus, Subject: a.livePaper.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextSlotMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(a.nextPoolParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextRubric)),
			ContentFingerprint: a.fp, VariantOfID: variantOf, UsageCount: 1, NormalizedText: a.normText,
			Column28: a.embVec, EmbeddingSpace: a.embSpace, CreatedAt: a.stamp, UpdatedAt: a.stamp, Column32: false,
		})
		if err != nil {
			return savedRow, nil, err
		}
		indexQIDs = append(indexQIDs, newPool.ID)
		if a.livePoolQ != nil {
			dec := a.livePoolQ.UsageCount - 1
			if dec < 0 {
				dec = 0
			}
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: a.livePoolQ.ID, UsageCount: dec, UpdatedAt: a.stamp,
			}); err != nil {
				return savedRow, nil, err
			}
		}
		if a.existingItem != nil {
			if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
				ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: newPool.ID, OwnerID: a.existingItem.OwnerID,
				OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
				PartScoresOverride: nil, RubricOverride: nil, CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
			}); err != nil {
				return savedRow, nil, err
			}
		}
		savedRow, err = qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: a.old.ID, PaperID: a.old.PaperID, OwnerID: a.old.OwnerID, QuestionID: &newPool.ID,
			OrderIndex: a.old.OrderIndex, No: a.nextNo, Kind: a.nextKind, MaxScore: a.nextSlotMax,
			StemLatex: a.normStem, OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct),
			OptionLayout: a.normLayout, Parts: mustJSON(a.nextPoolParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextRubric)),
			NormalizedText: a.normText, Column27: a.embVec, EmbeddingSpace: a.embSpace,
			CreatedAt: a.old.CreatedAt, UpdatedAt: a.stamp, Column31: false,
		})
		if err != nil {
			return savedRow, nil, err
		}
		if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{a.old.ID}, a.pid, a.baseFigKey, a.normStruct, a.nextPoolParts); err != nil {
			return savedRow, nil, err
		}
		return savedRow, indexQIDs, nil
	}

	effParts := applyPartScoresOverride(a.nextPoolParts, a.nextSlotOver)
	if a.existingItem != nil {
		var overJSON []byte
		if a.nextSlotOver != nil {
			overJSON = mustJSON(a.nextSlotOver)
		}
		if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: a.existingItem.QuestionID, OwnerID: a.existingItem.OwnerID,
			OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
			PartScoresOverride: overJSON, RubricOverride: a.existingItem.RubricOverride,
			CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
		}); err != nil {
			return savedRow, nil, err
		}
	}
	var err error
	savedRow, err = qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: a.old.ID, PaperID: a.old.PaperID, OwnerID: a.old.OwnerID, QuestionID: a.old.QuestionID,
		OrderIndex: a.old.OrderIndex, No: a.nextNo, Kind: a.nextKind, MaxScore: a.nextSlotMax,
		StemLatex: a.normStem, OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct),
		OptionLayout: a.normLayout, Parts: mustJSON(effParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
		AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
		FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
		FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextRubric)),
		NormalizedText: a.normText, Column27: a.embVec, EmbeddingSpace: a.embSpace,
		CreatedAt: a.old.CreatedAt, UpdatedAt: a.stamp, Column31: a.textUnchanged,
	})
	if err != nil {
		return savedRow, nil, err
	}
	keptSet := make(map[string]bool)
	for _, k := range collectFigureKeys(a.baseFigKey, a.normStruct, a.nextPoolParts) {
		keptSet[k] = true
	}
	for _, k := range collectFigureKeys(a.old.FigureImageKey, parseStructuredOptions(a.old.StructuredOptions), parseQuestionParts(a.old.Parts)) {
		if !keptSet[k] {
			a.retired[k] = struct{}{}
		}
	}
	if a.livePoolQ != nil {
		prevDef := a.livePoolQ.DefaultMaxScore
		updatedPool, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: a.livePoolQ.ID, OwnerID: a.livePoolQ.OwnerID, PoolStatus: a.livePoolQ.PoolStatus, Subject: a.livePoolQ.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextPoolDefMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(a.nextPoolParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextRubric)),
			ContentFingerprint: a.fp, VariantOfID: a.livePoolQ.VariantOfID, UsageCount: a.livePoolQ.UsageCount,
			NormalizedText: a.normText, Column28: a.embVec, EmbeddingSpace: a.embSpace,
			CreatedAt: a.livePoolQ.CreatedAt, UpdatedAt: a.stamp, Column32: a.textUnchanged,
		})
		if err != nil {
			return savedRow, nil, err
		}
		if !a.textUnchanged {
			indexQIDs = append(indexQIDs, updatedPool.ID)
		}
		if err := syncPoolQuestionToPapersAndMistakesTx(ctx, qtx, updatedPool, prevDef, a.lockedPapers, a.stamp, a.retired, a.autoEmbed, a.old.ID); err != nil {
			return savedRow, nil, err
		}
	}
	if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{a.old.ID, derefStr(a.old.QuestionID)}, a.pid, a.baseFigKey, a.normStruct, a.nextPoolParts); err != nil {
		return savedRow, nil, err
	}
	return savedRow, indexQIDs, nil
}
