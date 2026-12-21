package pool

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

const copyInsteadMsg = "请在题库另存为独立变式，保留原卷，再用变式新建试卷。"

func (s *Service) execForkVariantTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	actor Actor,
	live sqlcgen.LockQuestionByIDRow,
	targetQID, rebindPaperItemID, extraPaperID string,
	lockedPapers map[string]sqlcgen.LockPaperByIDRow,
	rebindBatches []sqlcgen.Batch,
	nextPoolStatus, nextSubject, nextKind string,
	nextDefaultMax float64,
	norm normalizedQuestionContent,
	nextAns, nextAna, nextAnsSrc, nextFigKind string,
	nextDiagSpec []byte,
	nextFigTikz, nextFigCaption, nextFigKey *string,
	nextFigMode string,
	optJSONRaw, structOptsRaw, partsRaw, kpRaw, rubricRaw []byte,
	textChanged, autoLocalEmbed bool,
	nextEmbedLit, nextEmbedSpace string,
	stamp time.Time,
) (patchTxOutcome, error) {
	var reboundItem *sqlcgen.PaperItem
	var mirrorPQ *sqlcgen.LockPaperQuestionByIDRow

	if rebindPaperItemID != "" {
		candPI, err := qtx.GetPaperItemByID(ctx, rebindPaperItemID)
		if err != nil {
			if db.IsNotFound(err) {
				return patchTxOutcome{}, errNotFound("记录不存在")
			}
			return patchTxOutcome{}, err
		}
		if err := requireOwnerOrAdmin(actor, candPI.OwnerID); err != nil {
			return patchTxOutcome{}, err
		}
		if candPI.PaperID != extraPaperID {
			return patchTxOutcome{}, errLockOrderRetry
		}
		lockedPaper, ok := lockedPapers[candPI.PaperID]
		if !ok {
			return patchTxOutcome{}, errLockOrderRetry
		}
		if err := assertPaperIdleForRebindTx(ctx, qtx, lockedPaper, rebindBatches); err != nil {
			return patchTxOutcome{}, err
		}
		pi, err := qtx.LockPaperItemByID(ctx, rebindPaperItemID)
		if err != nil {
			if db.IsNotFound(err) {
				return patchTxOutcome{}, errNotFound("记录不存在")
			}
			return patchTxOutcome{}, err
		}
		if err := requireOwnerOrAdmin(actor, pi.OwnerID); err != nil {
			return patchTxOutcome{}, err
		}
		if pi.PaperID != candPI.PaperID {
			return patchTxOutcome{}, errLockOrderRetry
		}
		if pi.QuestionID != live.ID {
			return patchTxOutcome{}, errBad("指定试卷槽位未绑定当前题目")
		}
		mirror, err := lockUnusedMirrorTx(ctx, qtx, pi)
		if err != nil {
			return patchTxOutcome{}, err
		}
		reboundItem = &pi
		mirrorPQ = mirror
	}

	embedLit, embedSpace := nextEmbedLit, nextEmbedSpace
	if !textChanged {
		if live.HasEmbedding {
			if embRow, err := qtx.GetQuestionEmbeddingLiteral(ctx, live.ID); err == nil && embRow.EmbeddingLiteral != "" {
				embedLit = embRow.EmbeddingLiteral
				embedSpace = embRow.EmbeddingSpace
			}
		}
		if embedLit == "" && autoLocalEmbed {
			seed := norm.NormalizedText
			if seed == "" {
				seed = norm.StemLatex
			}
			embedLit = FormatVectorLiteral(LocalTextEmbedding1536(seed))
			embedSpace = LocalEmbeddingSpace
		}
	}

	usageCount := int32(0)
	if reboundItem != nil {
		usageCount = 1
	}
	parentID := live.ID
	created, err := qtx.InsertQuestion(ctx, sqlcgen.InsertQuestionParams{
		ID: targetQID, OwnerID: live.OwnerID, PoolStatus: nextPoolStatus, Subject: nextSubject,
		Kind: nextKind, DefaultMaxScore: nextDefaultMax, StemLatex: norm.StemLatex,
		OptionsJson: optJSONRaw, StructuredOptions: structOptsRaw, OptionLayout: norm.OptionLayout,
		Parts: partsRaw, AnswerLatex: nextAns, AnalysisLatex: nextAna, AnswerSource: nextAnsSrc,
		FigureKind: nextFigKind, DiagramSpec: nextDiagSpec, FigureSvg: norm.FigureSvg,
		FigureTikz: nextFigTikz, FigureCaption: nextFigCaption, FigureImageKey: nextFigKey,
		FigureMode: nextFigMode, KnowledgePoints: kpRaw, Rubric: rubricRaw,
		ContentFingerprint: norm.ContentFingerprint, VariantOfID: &parentID, UsageCount: usageCount,
		NormalizedText: norm.NormalizedText, Column28: embedLit, EmbeddingSpace: embedSpace,
		CreatedAt: stamp, UpdatedAt: stamp,
	})
	if err != nil {
		return patchTxOutcome{}, err
	}

	if reboundItem != nil {
		if err := qtx.RebindPaperItem(ctx, sqlcgen.RebindPaperItemParams{
			ID: reboundItem.ID, QuestionID: created.ID, MaxScore: created.DefaultMaxScore,
			UpdatedAt: nextUpdatedAt(s.nowFn, reboundItem.UpdatedAt, stamp),
		}); err != nil {
			return patchTxOutcome{}, err
		}
		decUsage := live.UsageCount - 1
		if decUsage < 0 {
			decUsage = 0
		}
		if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
			ID: live.ID, UsageCount: decUsage, UpdatedAt: stamp,
		}); err != nil {
			return patchTxOutcome{}, err
		}
		if mirrorPQ != nil {
			newQID := created.ID
			if err := qtx.UpdatePaperQuestionSyncWithEmbed(ctx, sqlcgen.UpdatePaperQuestionSyncWithEmbedParams{
				ID: mirrorPQ.ID, QuestionID: &newQID, Kind: created.Kind, MaxScore: created.DefaultMaxScore,
				StemLatex: created.StemLatex, OptionsJson: optJSONRaw, StructuredOptions: structOptsRaw,
				OptionLayout: norm.OptionLayout, Parts: partsRaw, AnswerLatex: nextAns, AnalysisLatex: nextAna,
				AnswerSource: nextAnsSrc, FigureKind: nextFigKind, DiagramSpec: nextDiagSpec,
				FigureSvg: norm.FigureSvg, FigureTikz: nextFigTikz, FigureCaption: nextFigCaption,
				FigureImageKey: nextFigKey, FigureMode: nextFigMode, KnowledgePoints: kpRaw, Rubric: rubricRaw,
				NormalizedText: norm.NormalizedText, Column23: embedLit, EmbeddingSpace: embedSpace,
				UpdatedAt: nextUpdatedAt(s.nowFn, mirrorPQ.UpdatedAt, stamp),
			}); err != nil {
				return patchTxOutcome{}, err
			}
			if lp, ok := lockedPapers[reboundItem.PaperID]; ok {
				paperQs, err := qtx.ListPaperQuestionsForLatex(ctx, lp.ID)
				if err != nil {
					return patchTxOutcome{}, err
				}
				if err := qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
					ID: lp.ID, FullLatex: renderPaperFullLatex(lp.Title, paperQs),
					UpdatedAt: nextUpdatedAt(s.nowFn, lp.UpdatedAt, stamp),
				}); err != nil {
					return patchTxOutcome{}, err
				}
			}
			if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{mirrorPQ.ID}, reboundItem.PaperID,
				nextFigKey, norm.StructuredOptions, norm.Parts); err != nil {
				return patchTxOutcome{}, err
			}
		}
	}

	if err := s.enqueueIndexVectorsTx(ctx, tx, live.OwnerID, []string{created.ID}); err != nil {
		return patchTxOutcome{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return patchTxOutcome{}, err
	}

	view := buildPoolQuestionView(poolQuestionRowFields{
		ID: created.ID, OwnerID: created.OwnerID, PoolStatus: created.PoolStatus, Subject: created.Subject,
		Kind: created.Kind, DefaultMaxScore: created.DefaultMaxScore, StemLatex: created.StemLatex,
		OptionsJson: created.OptionsJson, StructuredOptions: created.StructuredOptions,
		OptionLayout: created.OptionLayout, Parts: created.Parts, AnswerLatex: created.AnswerLatex,
		AnalysisLatex: created.AnalysisLatex, AnswerSource: created.AnswerSource,
		FigureKind: created.FigureKind, DiagramSpec: created.DiagramSpec, FigureSvg: created.FigureSvg,
		FigureTikz: created.FigureTikz, FigureCaption: created.FigureCaption, FigureImageKey: created.FigureImageKey,
		FigureMode: created.FigureMode, KnowledgePoints: created.KnowledgePoints, Rubric: created.Rubric,
		ContentFingerprint: created.ContentFingerprint, VariantOfID: created.VariantOfID,
		UsageCount: created.UsageCount, NormalizedText: created.NormalizedText,
		HasEmbedding: created.HasEmbedding, EmbeddingSpace: created.EmbeddingSpace,
		CreatedAt: created.CreatedAt, UpdatedAt: created.UpdatedAt,
	}, 0, false)
	return patchTxOutcome{Question: view, Forked: true, SourceQuestionID: live.ID}, nil
}

func assertPaperIdleForRebindTx(
	ctx context.Context, qtx *sqlcgen.Queries, paper sqlcgen.LockPaperByIDRow, batches []sqlcgen.Batch,
) error {
	busy := "试卷正在使用中，无法替换原题。" + copyInsteadMsg
	if paper.Status == "queued" || paper.Status == "extracting" {
		return errConflict(busy)
	}
	batchIDs := make([]string, 0, len(batches))
	for _, b := range batches {
		if b.Published {
			return errConflict(busy)
		}
		batchIDs = append(batchIDs, b.ID)
	}
	if len(batchIDs) == 0 {
		return nil
	}
	asgns, err := qtx.BatchAssignmentsByBatchIDs(ctx, batchIDs)
	if err != nil {
		return err
	}
	asgnIDs := make([]string, len(asgns))
	for i, a := range asgns {
		asgnIDs[i] = a.ID
	}
	if len(asgnIDs) > 0 {
		lockedAsgns, err := qtx.LockAssignmentsByIDs(ctx, sortedUnique(asgnIDs))
		if err != nil {
			return err
		}
		for _, a := range lockedAsgns {
			if a.Status == "open" {
				return errConflict(busy)
			}
			st, err := qtx.HasAssignmentSubStates(ctx, a.ID)
			if err != nil {
				return err
			}
			if st.HasActive {
				return errConflict(busy)
			}
		}
	}
	subIDs, err := qtx.ListSubmissionIDsByBatchIDs(ctx, batchIDs)
	if err != nil {
		return err
	}
	if len(subIDs) > 0 {
		lockedSubs, err := qtx.LockSubmissionsByIDs(ctx, sortedUnique(subIDs))
		if err != nil {
			return err
		}
		for _, sub := range lockedSubs {
			if sub.Status == "queued" || sub.Status == "grading" {
				return errConflict(busy)
			}
		}
	}
	return nil
}

func lockUnusedMirrorTx(ctx context.Context, qtx *sqlcgen.Queries, item sqlcgen.PaperItem) (*sqlcgen.LockPaperQuestionByIDRow, error) {
	var targetID string
	if direct, err := qtx.LockPaperQuestionByID(ctx, item.ID); err == nil {
		return checkLockedMirrorUnused(ctx, qtx, item, direct)
	} else if !db.IsNotFound(err) {
		return nil, err
	}
	byNo, err := qtx.FindPaperQuestionByPaperAndNo(ctx, sqlcgen.FindPaperQuestionByPaperAndNoParams{
		PaperID: item.PaperID,
		No:      item.No,
	})
	if err != nil {
		return nil, err
	}
	if len(byNo) != 1 {
		return nil, errConflict("卷内题目关联异常。" + copyInsteadMsg)
	}
	targetID = byNo[0].ID
	mirror, err := qtx.LockPaperQuestionByID(ctx, targetID)
	if err != nil {
		return nil, errConflict("卷内题目关联异常。" + copyInsteadMsg)
	}
	return checkLockedMirrorUnused(ctx, qtx, item, mirror)
}

func checkLockedMirrorUnused(
	ctx context.Context, qtx *sqlcgen.Queries, item sqlcgen.PaperItem, mirror sqlcgen.LockPaperQuestionByIDRow,
) (*sqlcgen.LockPaperQuestionByIDRow, error) {
	if mirror.PaperID != item.PaperID || mirror.OwnerID != item.OwnerID ||
		(mirror.QuestionID != nil && *mirror.QuestionID != item.QuestionID) {
		return nil, errConflict("卷内题目关联异常。" + copyInsteadMsg)
	}
	hist, err := qtx.HasPositionHistory(ctx, sqlcgen.HasPositionHistoryParams{
		ItemIds: []string{item.ID},
		PqIds:   []string{mirror.ID},
	})
	if err != nil {
		return nil, err
	}
	if hist.HasResults || hist.HasMistakes {
		return nil, errConflict("该位置已关联答卷或错题，无法替换原题。" + copyInsteadMsg)
	}
	return &mirror, nil
}
