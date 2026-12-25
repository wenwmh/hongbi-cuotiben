package extract

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type plannedDocxQuestion struct {
	orderIdx  int
	pq        PreparedDocxQuestion
	slotID    string
	poolQID   string
	isNewPool bool
	fp        string
	figKey    *string
	optsRaw   []byte
	sOptsRaw  []byte
	partsRaw  []byte
	kpsRaw    []byte
	rubricRaw []byte
}

func (s *Service) persistDocxPaperTx(
	reqCtx, opCtx context.Context,
	ownerID, paperID, title, subject string,
	promptTemplateID *string,
	sourceFiles, answerFiles []figures.SourceFile,
	parsedQs []PreparedDocxQuestion,
	figKeyByImgID map[string]string,
) (sqlcgen.InsertPaperRow, []figures.PaperQuestionView, error) {
	var savedPaper sqlcgen.InsertPaperRow
	var savedViews []figures.PaperQuestionView
	err := runTxWithLockRetry(reqCtx, opCtx, "Word (.docx) 导入超时，请重试", func() error {
		p, views, txErr := s.persistDocxPaperTxOnce(
			reqCtx, opCtx, ownerID, paperID, title, subject,
			promptTemplateID, sourceFiles, answerFiles, parsedQs, figKeyByImgID,
		)
		if txErr != nil {
			return txErr
		}
		savedPaper = p
		savedViews = views
		return nil
	})
	return savedPaper, savedViews, err
}

func (s *Service) persistDocxPaperTxOnce(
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

	// Stage 1: papers (exclusive insert on new paperID).
	savedPaper, err := qtx.InsertPaper(opCtx, sqlcgen.InsertPaperParams{
		ID: paperID, OwnerID: ownerID, Title: title, Subject: subject,
		SourceFiles: sfRaw, AnswerFiles: afRaw, PageCount: 0, Status: "done",
		ProgressText: "Word 导入完成", FullLatex: "", PromptTemplateID: promptTemplateID,
		SourceKind: "library", CreatedAt: stamp, UpdatedAt: stamp,
	})
	if err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}

	// Pre-compute fingerprints and batch-lookup existing pool questions before locking in COLLATE "C" order.
	plans := make([]plannedDocxQuestion, len(parsedQs))
	fpSet := make(map[string]struct{}, len(parsedQs))
	for idx, pq := range parsedQs {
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
		if fp != "" {
			fpSet[fp] = struct{}{}
		}
		plans[idx] = plannedDocxQuestion{
			orderIdx: idx, pq: pq, slotID: uuid.NewString(), fp: fp, figKey: figKeyPtr,
			optsRaw: optsRaw, sOptsRaw: sOptsRaw, partsRaw: partsRaw, kpsRaw: kpsRaw, rubricRaw: rubricRaw,
		}
	}

	candByFP := make(map[string]string)
	if len(fpSet) > 0 {
		existingRows, err := qtx.ListPoolQuestionsByFingerprints(opCtx, sqlcgen.ListPoolQuestionsByFingerprintsParams{
			OwnerID: ownerID, Column2: sortedSetKeys(fpSet),
		})
		if err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		for _, r := range existingRows {
			if _, ok := candByFP[r.ContentFingerprint]; !ok {
				candByFP[r.ContentFingerprint] = r.ID
			}
		}
	}

	// Stage 2: lock ALL matched existing questions in a single COLLATE "C" ASC batch.
	lockedByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(candByFP))
	if len(candByFP) > 0 {
		candIDSet := make(map[string]struct{}, len(candByFP))
		for _, id := range candByFP {
			candIDSet[id] = struct{}{}
		}
		lockedQs, err := qtx.LockQuestionsByIDs(opCtx, sortedSetKeys(candIDSet))
		if err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		for _, lq := range lockedQs {
			lockedByID[lq.ID] = lq
		}
	}

	// Resolve pool question IDs and deduplicate within this paper import batch.
	usageInc := make(map[string]int32)
	newPoolByFP := make(map[string]string)
	newPoolUsage := make(map[string]int32)
	var newPoolPlans []*plannedDocxQuestion
	savedQIDSet := make(map[string]struct{}, len(plans))

	for i := range plans {
		pl := &plans[i]
		if pl.fp != "" {
			if candID, ok := candByFP[pl.fp]; ok {
				if lq, locked := lockedByID[candID]; locked && lq.ContentFingerprint == pl.fp {
					pl.poolQID = lq.ID
					usageInc[lq.ID]++
					savedQIDSet[lq.ID] = struct{}{}
					continue
				}
			}
			if prevNewID, dup := newPoolByFP[pl.fp]; dup {
				pl.poolQID = prevNewID
				newPoolUsage[prevNewID]++
				continue
			}
		}
		pl.poolQID = uuid.NewString()
		pl.isNewPool = true
		newPoolUsage[pl.poolQID] = 1
		if pl.fp != "" {
			newPoolByFP[pl.fp] = pl.poolQID
		}
		newPoolPlans = append(newPoolPlans, pl)
		savedQIDSet[pl.poolQID] = struct{}{}
	}

	// Stage 2 writes: questions in COLLATE "C" ASC order (existing updates, then new inserts).
	for _, qid := range sortedMapKeysInt32(usageInc) {
		lq := lockedByID[qid]
		if err := qtx.UpdateQuestionUsageCount(opCtx, sqlcgen.UpdateQuestionUsageCountParams{
			ID: qid, UsageCount: lq.UsageCount + usageInc[qid], UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
	}
	sort.Slice(newPoolPlans, func(i, j int) bool { return newPoolPlans[i].poolQID < newPoolPlans[j].poolQID })
	for _, pl := range newPoolPlans {
		if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		pq := pl.pq
		if _, err := qtx.UpsertQuestion(opCtx, sqlcgen.UpsertQuestionParams{
			ID: pl.poolQID, OwnerID: ownerID, PoolStatus: "verified", Subject: subject,
			Kind: pq.Kind, DefaultMaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
			OptionsJson: pl.optsRaw, StructuredOptions: pl.sOptsRaw, OptionLayout: pq.OptionLayout,
			Parts: pl.partsRaw, AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex,
			AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind, DiagramSpec: pq.DiagramSpec,
			FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
			FigureImageKey: pl.figKey, FigureMode: "auto", KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw,
			ContentFingerprint: pl.fp, UsageCount: newPoolUsage[pl.poolQID], NormalizedText: pq.NormalizedText,
			EmbeddingSpace: "", CreatedAt: stamp, UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
	}

	// Stage 3 writes: paper_items in COLLATE "C" ASC order.
	sortedBySlot := make([]*plannedDocxQuestion, len(plans))
	for i := range plans {
		sortedBySlot[i] = &plans[i]
	}
	sort.Slice(sortedBySlot, func(i, j int) bool { return sortedBySlot[i].slotID < sortedBySlot[j].slotID })
	for _, pl := range sortedBySlot {
		if err := qtx.UpsertPaperItem(opCtx, sqlcgen.UpsertPaperItemParams{
			ID: pl.slotID, PaperID: paperID, QuestionID: pl.poolQID, OwnerID: ownerID,
			OrderIndex: int32(pl.orderIdx), No: pl.pq.No, MaxScore: pl.pq.MaxScore,
			CreatedAt: stamp, UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
	}

	// Stage 4 writes: paper_questions in COLLATE "C" ASC order.
	savedByOrder := make([]figures.PaperQuestionView, len(plans))
	latexRows := make([]figsql.ListPaperQuestionsByPaperIDRow, len(plans))
	for _, pl := range sortedBySlot {
		qidCopy := pl.poolQID
		pq := pl.pq
		savedPQ, err := qtx.UpsertPaperQuestion(opCtx, sqlcgen.UpsertPaperQuestionParams{
			ID: pl.slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &qidCopy,
			OrderIndex: int32(pl.orderIdx), No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore,
			StemLatex: pq.StemLatex, OptionsJson: pl.optsRaw, StructuredOptions: pl.sOptsRaw,
			OptionLayout: pq.OptionLayout, Parts: pl.partsRaw, AnswerLatex: pq.AnswerLatex,
			AnalysisLatex: pq.AnalysisLatex, AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind,
			DiagramSpec: pq.DiagramSpec, FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz,
			FigureCaption: pq.FigureCaption, FigureImageKey: pl.figKey, FigureMode: "auto",
			KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw, NormalizedText: pq.NormalizedText,
			EmbeddingSpace: "", CreatedAt: stamp, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
		savedByOrder[pl.orderIdx] = pqRowToView(savedPQ)
		latexRows[pl.orderIdx] = figsql.ListPaperQuestionsByPaperIDRow{
			ID: savedPQ.ID, OrderIndex: savedPQ.OrderIndex, No: savedPQ.No,
			StemLatex: savedPQ.StemLatex, OptionsJson: savedPQ.OptionsJson,
			StructuredOptions: savedPQ.StructuredOptions, OptionLayout: savedPQ.OptionLayout,
			Parts: savedPQ.Parts, AnswerLatex: savedPQ.AnswerLatex, AnalysisLatex: savedPQ.AnalysisLatex,
			FigureTikz: savedPQ.FigureTikz, FigureCaption: savedPQ.FigureCaption,
		}
	}

	fullLatex := figures.RenderPaperFullLatex(title, latexRows)
	if err := qtx.UpdatePaperFullLatex(opCtx, sqlcgen.UpdatePaperFullLatexParams{
		ID: paperID, FullLatex: fullLatex, UpdatedAt: stamp,
	}); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	savedPaper.FullLatex = fullLatex

	savedQIDs := sortedSetKeys(savedQIDSet)
	if s.riverClient != nil && len(savedQIDs) > 0 {
		if _, err := s.riverClient.InsertTx(opCtx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQIDs, PaperID: paperID, OwnerID: ownerID,
		}, nil); err != nil {
			return sqlcgen.InsertPaperRow{}, nil, err
		}
	}

	if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	if err := tx.Commit(opCtx); err != nil {
		return sqlcgen.InsertPaperRow{}, nil, err
	}
	return savedPaper, savedByOrder, nil
}
