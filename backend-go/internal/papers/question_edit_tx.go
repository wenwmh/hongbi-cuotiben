package papers

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type editWriteArgs struct {
	mode               string
	pid                string
	livePaper          sqlcgen.Paper
	lockedPapers       map[string]sqlcgen.Paper
	old                sqlcgen.LockPaperQuestionsByIDsRow
	existingItem       *sqlcgen.PaperItem
	livePoolQ          *sqlcgen.LockQuestionsByIDsRow
	lockedItemByID     map[string]sqlcgen.PaperItem
	lockedPQs          []sqlcgen.LockPaperQuestionsByIDsRow
	nextNo             string
	nextKind           string
	nextSlotMax        float64
	nextPoolDefMax     float64
	nextSlotOver       map[string]float64
	normStem           string
	normJSON           []string
	normStruct         []StructuredOption
	normLayout         string
	nextPoolParts      []QuestionPart
	nextAns            string
	nextAna            string
	nextAnsSrc         string
	nextFigKind        string
	nextDiagram        []byte
	cleanSvg           *string
	nextTikz           *string
	nextCap            *string
	baseFigKey         *string
	nextFigMode        string
	nextKP             []string
	nextPoolRubric     []RubricItem
	nextSlotRubricOver []byte
	nextSlotRubric     []RubricItem
	fp                 string
	normText           string
	textUnchanged      bool
	embVec             string
	embSpace           string
	trust              editedTrustFields
	stamp              time.Time
	autoEmbed          bool
	retired            map[string]struct{}
}

func applyQuestionEditWriteTx(ctx context.Context, tx pgx.Tx, qtx *sqlcgen.Queries, a editWriteArgs) (PaperQuestionView, []string, error) {
	if a.nextAnsSrc == "teacher" || a.nextAnsSrc == "official" {
		if msg := paperConfirmAnswerBlocker(a); msg != "" {
			return PaperQuestionView{}, nil, errConflict(msg)
		}
	}
	var indexQIDs []string
	if a.mode == "fork_variant" {
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: []string{a.old.ID}, Column2: []string{a.old.ID},
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		if hist.HasResults || hist.HasMistakes {
			return PaperQuestionView{}, nil, errConflict("该位置已关联答卷或错题，无法替换原题。请在题库另存为独立变式，保留原卷，再用变式新建试卷。")
		}
		var variantOf *string
		if a.livePoolQ != nil {
			idCopy := a.livePoolQ.ID
			variantOf = &idCopy
		}
		poolStatus := resolveEditedPoolStatus(a)
		forkedParts := applyPartScoresOverride(a.nextPoolParts, a.nextSlotOver)
		newPool, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: uuid.NewString(), OwnerID: a.livePaper.OwnerID, PoolStatus: poolStatus, Subject: a.livePaper.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextSlotMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(forkedParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextSlotRubric)),
			ContentFingerprint: a.fp, VariantOfID: variantOf, UsageCount: 1, NormalizedText: a.normText,
			Column28: a.embVec, EmbeddingSpace: a.embSpace, CreatedAt: a.stamp, UpdatedAt: a.stamp, Column32: false,
			Difficulty: a.trust.difficulty, AssessmentSource: a.trust.assessmentSource,
			ReviewedSvgHash: a.trust.reviewedSvgHash, HasAnswerConflict: a.trust.hasAnswerConflict,
			Column37: a.trust.mathWitnessStatus, IsPlaceholderStem: a.trust.isPlaceholderStem,
			Column39: nonEmptyJSONArray(a.trust.mergeDiagnostics),
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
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
				return PaperQuestionView{}, nil, err
			}
		}
		if a.existingItem != nil {
			if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
				ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: newPool.ID, OwnerID: a.existingItem.OwnerID,
				OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
				PartScoresOverride: nil, RubricOverride: nil, CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
			}); err != nil {
				return PaperQuestionView{}, nil, err
			}
		}
		saved, err := qtx.GetPaperQuestionByID(ctx, a.old.ID)
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		view := getRowToPQView(saved)
		if NormalizeQuestionNo(a.old.No) != NormalizeQuestionNo(saved.No) {
			if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, a.pid, a.stamp, &view); err != nil {
				return PaperQuestionView{}, nil, err
			}
		}
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID: a.pid, UpdatedAt: a.stamp,
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := db.PruneStaleSpatialRegions(ctx, tx, newPool.ID, []string{a.old.ID}, a.pid); err != nil {
			return PaperQuestionView{}, nil, err
		}
		view.PoolStatus = newPool.PoolStatus
		return view, indexQIDs, nil
	}

	// Strict write order: questions -> paper_items -> reindex -> papers.updated_at -> mistakes
	var updatedPool *sqlcgen.UpsertQuestionRow
	var prevDef float64
	if a.livePoolQ != nil {
		prevDef = a.livePoolQ.DefaultMaxScore
		nextPoolStatus := resolveEditedPoolStatus(a)
		up, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: a.livePoolQ.ID, OwnerID: a.livePoolQ.OwnerID, PoolStatus: nextPoolStatus, Subject: a.livePoolQ.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextPoolDefMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(nonNilParts(a.nextPoolParts)), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextPoolRubric)),
			ContentFingerprint: a.fp, VariantOfID: a.livePoolQ.VariantOfID, UsageCount: a.livePoolQ.UsageCount,
			NormalizedText: a.normText, Column28: a.embVec, EmbeddingSpace: a.embSpace,
			CreatedAt: a.livePoolQ.CreatedAt, UpdatedAt: a.stamp, Column32: a.textUnchanged,
			Difficulty: a.trust.difficulty, AssessmentSource: a.trust.assessmentSource,
			ReviewedSvgHash: a.trust.reviewedSvgHash, HasAnswerConflict: a.trust.hasAnswerConflict,
			Column37: a.trust.mathWitnessStatus, IsPlaceholderStem: a.trust.isPlaceholderStem,
			Column39: nonEmptyJSONArray(a.trust.mergeDiagnostics),
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		updatedPool = &up
		if !a.textUnchanged {
			indexQIDs = append(indexQIDs, up.ID)
		}
	}

	if a.existingItem != nil {
		var overJSON []byte
		if a.nextSlotOver != nil {
			overJSON = mustJSON(a.nextSlotOver)
		}
		if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: a.existingItem.QuestionID, OwnerID: a.existingItem.OwnerID,
			OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
			PartScoresOverride: overJSON, RubricOverride: a.nextSlotRubricOver,
			CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	var syncPlan *poolSyncPlan
	if updatedPool != nil {
		var err error
		syncPlan, err = prepareAndWriteOtherPoolItemsTx(ctx, qtx, *updatedPool, prevDef, a.lockedItemByID, a.lockedPQs, a.stamp, a.retired, a.old.ID)
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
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

	saved, err := qtx.GetPaperQuestionByID(ctx, a.old.ID)
	if err != nil {
		return PaperQuestionView{}, nil, err
	}
	view := getRowToPQView(saved)
	if NormalizeQuestionNo(a.old.No) != NormalizeQuestionNo(saved.No) {
		if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, a.pid, a.stamp, &view); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	affectedPIDs := map[string]bool{a.pid: true}
	if syncPlan != nil {
		for pid := range syncPlan.affectedPIDs {
			affectedPIDs[pid] = true
		}
	}
	pids := make([]string, 0, len(affectedPIDs))
	for pid := range affectedPIDs {
		pids = append(pids, pid)
	}
	for _, pid := range uniqueNonEmptySorted(pids) {
		pRow, ok := a.lockedPapers[pid]
		if !ok {
			continue
		}
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID: pid, UpdatedAt: nextUpdatedAt(a.stamp, pRow.UpdatedAt),
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Table mistakes ALWAYS LAST!
	if updatedPool != nil && syncPlan != nil {
		if err := syncLinkedMistakesTx(ctx, tx, *updatedPool, syncPlan.linkedPQIDs, a.stamp, a.retired, a.autoEmbed); err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := db.PruneStaleSpatialRegions(ctx, tx, updatedPool.ID, append([]string{updatedPool.ID}, syncPlan.linkedPQIDs...), ""); err != nil {
			return PaperQuestionView{}, nil, err
		}
	} else {
		if err := db.PruneStaleSpatialRegions(ctx, tx, a.old.QuestionID, []string{a.old.ID, a.old.QuestionID}, a.pid); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}
	if updatedPool != nil {
		view.PoolStatus = updatedPool.PoolStatus
	} else if a.livePoolQ != nil {
		view.PoolStatus = a.livePoolQ.PoolStatus
	}
	return view, indexQIDs, nil
}

func getRowToPQView(r sqlcgen.GetPaperQuestionByIDRow) PaperQuestionView {
	v := pqRowToView(
		r.ID, r.PaperID, r.OwnerID, r.QuestionID, r.OrderIndex, r.No, r.Kind, r.MaxScore,
		r.PartScoresOverride, r.StemLatex, r.OptionsJson, r.StructuredOptions, r.OptionLayout, r.Parts,
		r.AnswerLatex, r.AnalysisLatex, r.AnswerSource, r.FigureKind, r.DiagramSpec,
		r.FigureSvg, r.FigureTikz, r.FigureCaption, r.FigureImageKey, r.FigureMode,
		r.KnowledgePoints, r.Rubric, r.NormalizedText, r.HasEmbedding, r.EmbeddingSpace,
		r.CreatedAt, r.UpdatedAt,
	)
	v.PoolStatus = r.PoolStatus
	attachPaperQuestionReadiness(&v, r.ReviewedSvgHash, r.HasAnswerConflict, r.MathWitnessStatus, r.IsPlaceholderStem)
	return v
}
