package extract

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func (s *Service) persistDocxPaperTx(
	reqCtx, opCtx context.Context,
	ownerID, paperID, title, subject string,
	promptTemplateID *string,
	sourceFiles, answerFiles []figures.SourceFile,
	parsedQs []PreparedDocxQuestion,
	figKeyByImgID map[string]string,
) (sqlcgen.InsertPaperRow, []figures.PaperQuestionView, error) {
	tx, err := s.pool.BeginTx(opCtx, pgx.TxOptions{})
	if err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := s.q.WithTx(tx)

	if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	stamp := nextMonotonicTime()
	sfRaw, _ := json.Marshal(sourceFiles)
	afRaw, _ := json.Marshal(answerFiles)
	savedPaper, err := qtx.InsertPaper(opCtx, sqlcgen.InsertPaperParams{
		ID: paperID, OwnerID: ownerID, Title: title, Subject: subject,
		SourceFiles: sfRaw, AnswerFiles: afRaw, PageCount: 0, Status: "done",
		ProgressText: "Word 导入完成", FullLatex: "", PromptTemplateID: promptTemplateID,
		SourceKind: "library", CreatedAt: stamp, UpdatedAt: stamp,
	})
	if err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}

	var savedQIDs []string
	var savedViews []figures.PaperQuestionView
	var latexRows []figsql.ListPaperQuestionsByPaperIDRow
	for idx, pq := range parsedQs {
		if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		var figKeyPtr *string
		if pq.FigureImageID != "" {
			if k, ok := figKeyByImgID[pq.FigureImageID]; ok {
				kc := k
				figKeyPtr = &kc
			}
		}
		optsRaw, _ := json.Marshal(pq.OptionsJson)
		sOptsRaw, _ := json.Marshal(pq.StructuredOptions)
		partsRaw, _ := json.Marshal(pq.Parts)
		kpsRaw, _ := json.Marshal(pq.KnowledgePoints)
		rubricRaw := rawJSONOrEmptyArray(pq.Rubric)
		fp := figures.ComputeQuestionFingerprint(pq.Kind, pq.StemLatex, pq.StructuredOptions, pq.OptionsJson, pq.Parts)

		var poolQID string
		if existing, ferr := qtx.FindPoolQuestionByFingerprint(opCtx, sqlcgen.FindPoolQuestionByFingerprintParams{
			OwnerID: ownerID, ContentFingerprint: fp,
		}); ferr == nil {
			poolQID = existing.ID
			_ = qtx.UpdateQuestionUsageCount(opCtx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: existing.ID, UsageCount: existing.UsageCount + 1, UpdatedAt: stamp,
			})
		} else if db.IsNotFound(ferr) {
			poolQID = uuid.NewString()
			_, err = qtx.UpsertQuestion(opCtx, sqlcgen.UpsertQuestionParams{
				ID: poolQID, OwnerID: ownerID, PoolStatus: "verified", Subject: subject,
				Kind: pq.Kind, DefaultMaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
				OptionsJson: optsRaw, StructuredOptions: sOptsRaw, OptionLayout: pq.OptionLayout,
				Parts: partsRaw, AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex,
				AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind, DiagramSpec: pq.DiagramSpec,
				FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
				FigureImageKey: figKeyPtr, FigureMode: "auto", KnowledgePoints: kpsRaw, Rubric: rubricRaw,
				ContentFingerprint: fp, UsageCount: 1, NormalizedText: pq.NormalizedText,
				EmbeddingSpace: "", CreatedAt: stamp, UpdatedAt: stamp,
			})
			if err != nil {
				return sqlcgen.InsertPaperRow{}, nil, err
			}
		} else {
			return sqlcgen.InsertPaperRow{}, nil, ferr
		}
		savedQIDs = append(savedQIDs, poolQID)

		slotID := uuid.NewString()
		if err := qtx.UpsertPaperItem(opCtx, sqlcgen.UpsertPaperItemParams{
			ID: slotID, PaperID: paperID, QuestionID: poolQID, OwnerID: ownerID,
			OrderIndex: int32(idx), No: pq.No, MaxScore: pq.MaxScore, CreatedAt: stamp, UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		qidCopy := poolQID
		savedPQ, err := qtx.UpsertPaperQuestion(opCtx, sqlcgen.UpsertPaperQuestionParams{
			ID: slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &qidCopy,
			OrderIndex: int32(idx), No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore,
			StemLatex: pq.StemLatex, OptionsJson: optsRaw, StructuredOptions: sOptsRaw,
			OptionLayout: pq.OptionLayout, Parts: partsRaw, AnswerLatex: pq.AnswerLatex,
			AnalysisLatex: pq.AnalysisLatex, AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind,
			DiagramSpec: pq.DiagramSpec, FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz,
			FigureCaption: pq.FigureCaption, FigureImageKey: figKeyPtr, FigureMode: "auto",
			KnowledgePoints: kpsRaw, Rubric: rubricRaw, NormalizedText: pq.NormalizedText,
			EmbeddingSpace: "", CreatedAt: stamp, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		savedViews = append(savedViews, pqRowToView(savedPQ))
		latexRows = append(latexRows, figsql.ListPaperQuestionsByPaperIDRow{
			ID: savedPQ.ID, OrderIndex: savedPQ.OrderIndex, No: savedPQ.No,
			StemLatex: savedPQ.StemLatex, OptionsJson: savedPQ.OptionsJson,
			StructuredOptions: savedPQ.StructuredOptions, OptionLayout: savedPQ.OptionLayout,
			Parts: savedPQ.Parts, AnswerLatex: savedPQ.AnswerLatex, AnalysisLatex: savedPQ.AnalysisLatex,
			FigureTikz: savedPQ.FigureTikz, FigureCaption: savedPQ.FigureCaption,
		})
	}

	fullLatex := figures.RenderPaperFullLatex(title, latexRows)
	if err := qtx.UpdatePaperFullLatex(opCtx, sqlcgen.UpdatePaperFullLatexParams{
		ID: paperID, FullLatex: fullLatex, UpdatedAt: stamp,
	}); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	savedPaper.FullLatex = fullLatex

	if s.riverClient != nil && len(savedQIDs) > 0 {
		_, _ = s.riverClient.InsertTx(opCtx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQIDs, PaperID: paperID, OwnerID: ownerID,
		}, nil)
	}

	if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	if err := tx.Commit(opCtx); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	return savedPaper, savedViews, nil
}
