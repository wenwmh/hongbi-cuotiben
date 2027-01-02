package extract

import (
	"context"
	"encoding/json"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type plannedDocxQuestion struct {
	status    string
	orderIdx  int
	pq        PreparedDocxQuestion
	slotID    string
	poolQID   string
	fp        string
	figKey    *string
	optsRaw   []byte
	sOptsRaw  []byte
	partsRaw  []byte
	kpsRaw    []byte
	rubricRaw []byte
}

// The edition digest intentionally ignores storage paths. Reject unsafe
// source keys before byte-identical media can inherit their old question ID.
func unreviewedDocxEdition(q sqlcgen.LockQuestionsByIDsRow) bool {
	unsafe := func(key *string, options []figures.StructuredOption) bool {
		if key != nil && history.UnreviewedBitmap(*key) {
			return true
		}
		for _, opt := range options {
			if opt.FigureImageKey != nil && history.UnreviewedBitmap(*opt.FigureImageKey) {
				return true
			}
		}
		return false
	}
	var options []figures.StructuredOption
	var parts []figures.QuestionPart
	if json.Unmarshal(q.StructuredOptions, &options) != nil || json.Unmarshal(q.Parts, &parts) != nil || unsafe(q.FigureImageKey, options) {
		return true
	}
	for _, part := range parts {
		if unsafe(part.FigureImageKey, part.StructuredOptions) {
			return true
		}
	}
	return false
}

func docxPoolStatus(q PreparedDocxQuestion, key *string) string {
	partsRaw, _ := json.Marshal(q.Parts)
	if domainpolicy.HasPlaceholderStem(q.StemLatex, q.No, partsRaw) {
		return "incomplete"
	}
	if q.figureUnknown || exports.IsMathVectorKind(q.FigureKind) && (q.FigureSvg == nil || exports.SanitizeSVG(*q.FigureSvg) == "") {
		return "incomplete"
	}
	hasBitmap := func(options []figures.StructuredOption) bool {
		for _, opt := range options {
			if opt.FigureImageKey != nil {
				return true
			}
		}
		return false
	}
	if hasBitmap(q.StructuredOptions) {
		return "incomplete"
	}
	for _, part := range q.Parts {
		if part.FigureImageKey != nil || hasBitmap(part.StructuredOptions) ||
			exports.IsMathVectorKind(part.FigureKind) && (part.FigureSvg == nil || exports.SanitizeSVG(*part.FigureSvg) == "") {
			return "incomplete"
		}
	}
	if q.FigureImageID != "" || key != nil {
		if key != nil && !history.UnreviewedBitmap(*key) && q.cleanIllustration && q.FigureKind == "illustration" {
			return "candidate"
		}
		return "incomplete"
	}
	if q.AnswerConflict {
		return "candidate"
	}
	switch strings.ToLower(strings.TrimSpace(q.MathWitnessStatus)) {
	case "unverified", "falsified":
		return "candidate"
	}
	if q.AnswerSource == "ai_generated" || q.AnswerSource == "ai_unverified" {
		return "candidate"
	}
	if domainpolicy.HasUnresolvedWarning(q.AnalysisLatex, partsRaw) {
		return "candidate"
	}
	if domainpolicy.PendingVectorReview(q.FigureKind, derefTrim(q.FigureSvg), nil) {
		return "candidate"
	}
	return "verified"
}

func (s *Service) persistDocxPaperTx(
	reqCtx, opCtx context.Context,
	ownerID, paperID, title, subject string,
	promptTemplateID *string,
	sourceFiles, answerFiles []figures.SourceFile,
	parsedQs []PreparedDocxQuestion,
	figKeyByImgID map[string]string,
) (sqlcgen.Paper, []figures.PaperQuestionView, string, error) {
	var outPaper sqlcgen.Paper
	var outViews []figures.PaperQuestionView
	var outFullLatex string
	err := runTxWithLockRetry(reqCtx, opCtx, "Word (.docx) 导入超时，请重试", func() error {
		savedPaper, savedViews, fullLatex, txErr := s.persistDocxPaperTxOnce(
			reqCtx, opCtx, ownerID, paperID, title, subject,
			promptTemplateID, sourceFiles, answerFiles, parsedQs, figKeyByImgID,
		)
		if txErr != nil {
			return txErr
		}
		outPaper = savedPaper
		outViews = savedViews
		outFullLatex = fullLatex
		return nil
	})
	return outPaper, outViews, outFullLatex, err
}

func (s *Service) persistDocxPaperTxOnce(
	reqCtx, opCtx context.Context,
	ownerID, paperID, title, subject string,
	promptTemplateID *string,
	sourceFiles, answerFiles []figures.SourceFile,
	parsedQs []PreparedDocxQuestion,
	figKeyByImgID map[string]string,
) (sqlcgen.Paper, []figures.PaperQuestionView, string, error) {
	tx, err := s.pool.BeginTx(opCtx, pgx.TxOptions{})
	if err != nil {
		return sqlcgen.Paper{}, nil, "", err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := s.q.WithTx(tx)

	if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return sqlcgen.Paper{}, nil, "", err
	}
	stamp := nextMonotonicTime()
	sfRaw, _ := json.Marshal(sourceFiles)
	afRaw, _ := json.Marshal(answerFiles)

	// Stage 1: papers (exclusive insert on new paperID).
	savedPaper, err := qtx.InsertPaper(opCtx, sqlcgen.InsertPaperParams{
		ID: paperID, OwnerID: ownerID, Title: title, Subject: subject,
		SourceFiles: sfRaw, AnswerFiles: afRaw, PageCount: 0, Status: "done",
		ProgressText: "Word 导入完成", PromptTemplateID: promptTemplateID,
		SourceKind: "library", CreatedAt: stamp, UpdatedAt: stamp,
	})
	if err != nil {
		return sqlcgen.Paper{}, nil, "", err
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

	candIDs := make(map[string]struct{})
	if len(fpSet) > 0 {
		existingRows, err := qtx.ListPoolQuestionsByFingerprints(opCtx, sqlcgen.ListPoolQuestionsByFingerprintsParams{
			OwnerID: ownerID, Column2: sortedSetKeys(fpSet),
		})
		if err != nil {
			return sqlcgen.Paper{}, nil, "", err
		}
		for _, r := range existingRows {
			candIDs[r.ID] = struct{}{}
		}
	}

	// Recheck every candidate under the same ordered locks used for usage updates.
	lockedByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(candIDs))
	if len(candIDs) > 0 {
		lockedQs, err := qtx.LockQuestionsByIDs(opCtx, sortedSetKeys(candIDs))
		if err != nil {
			return sqlcgen.Paper{}, nil, "", err
		}
		for _, lq := range lockedQs {
			lockedByID[lq.ID] = lq
		}
	}

	// Resolve pool question IDs and deduplicate within this paper import batch.
	usageInc := make(map[string]int32)
	editions := make(map[string]string)
	probe := docxProbe{opCtx, s.store, make(map[string]string)}
	for _, id := range sortedSetKeys(candIDs) {
		q, ok := lockedByID[id]
		if !ok || q.OwnerID != ownerID || (q.PoolStatus != "verified" && q.PoolStatus != "candidate") {
			continue
		}
		if unreviewedDocxEdition(q) {
			continue
		}
		key, known := probe.edition(q.ContentFingerprint, q.Kind, q.StemLatex, q.AnswerLatex, q.AnalysisLatex,
			q.FigureKind, q.FigureImageKey, q.FigureSvg, q.FigureTikz, q.FigureCaption, q.DiagramSpec,
			q.OptionsJson, q.StructuredOptions, q.Parts, q.OptionLayout)
		if known && editions[q.PoolStatus+key] == "" {
			editions[q.PoolStatus+key] = id
		}
	}
	newPoolUsage := make(map[string]int32)
	var newPoolPlans []*plannedDocxQuestion
	savedQIDSet := make(map[string]struct{}, len(plans))

	for i := range plans {
		pl := &plans[i]
		p := pl.pq
		key, known := probe.edition(pl.fp, p.Kind, p.StemLatex, p.AnswerLatex, p.AnalysisLatex,
			p.FigureKind, pl.figKey, p.FigureSvg, p.FigureTikz, p.FigureCaption, p.DiagramSpec,
			pl.optsRaw, pl.sOptsRaw, pl.partsRaw, p.OptionLayout)
		pl.status = docxPoolStatus(p, pl.figKey)
		if !known || pl.status == "incomplete" {
			pl.status = "incomplete"
			known = false
		}
		// A matching legacy auto-verified bitmap cannot upgrade a new import.
		key = pl.status + key
		if id := editions[key]; known && id != "" {
			pl.poolQID = id
			if _, existing := lockedByID[id]; existing {
				usageInc[id]++
			} else {
				newPoolUsage[id]++
			}
			savedQIDSet[id] = struct{}{}
			continue
		}
		pl.poolQID = uuid.NewString()
		newPoolUsage[pl.poolQID] = 1
		if known {
			editions[key] = pl.poolQID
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
			return sqlcgen.Paper{}, nil, "", err
		}
	}
	sort.Slice(newPoolPlans, func(i, j int) bool { return newPoolPlans[i].poolQID < newPoolPlans[j].poolQID })
	for _, pl := range newPoolPlans {
		if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
			return sqlcgen.Paper{}, nil, "", err
		}
		pq := pl.pq
		isPlaceholder := domainpolicy.HasPlaceholderStem(pq.StemLatex, pq.No, pl.partsRaw)
		if _, err := qtx.UpsertQuestion(opCtx, sqlcgen.UpsertQuestionParams{
			ID: pl.poolQID, OwnerID: ownerID, PoolStatus: pl.status, Subject: subject,
			Kind: pq.Kind, DefaultMaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
			OptionsJson: pl.optsRaw, StructuredOptions: pl.sOptsRaw, OptionLayout: pq.OptionLayout,
			Parts: pl.partsRaw, AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex,
			AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind, DiagramSpec: pq.DiagramSpec,
			FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
			FigureImageKey: pl.figKey, FigureMode: "auto", KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw,
			ContentFingerprint: pl.fp, UsageCount: newPoolUsage[pl.poolQID], NormalizedText: pq.NormalizedText,
			EmbeddingSpace: "", CreatedAt: stamp, UpdatedAt: stamp,
			HasAnswerConflict: pq.AnswerConflict,
			Column32:          normalizeMathWitnessStatus(pq.MathWitnessStatus),
			IsPlaceholderStem: isPlaceholder,
			Column34:          marshalMergeDiagnostics(pq.MergeDiagnostics),
		}); err != nil {
			return sqlcgen.Paper{}, nil, "", err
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
			return sqlcgen.Paper{}, nil, "", err
		}
	}

	// Read projected SSOT rows in order to build response views & dynamically render fullLatex.
	savedRows, err := qtx.ListPaperQuestionsByPaperID(opCtx, paperID)
	if err != nil {
		return sqlcgen.Paper{}, nil, "", err
	}
	savedByOrder := make([]figures.PaperQuestionView, 0, len(savedRows))
	latexRows := make([]figsql.ListPaperQuestionsByPaperIDRow, 0, len(savedRows))
	for _, r := range savedRows {
		savedByOrder = append(savedByOrder, pqViewFromRow(sqlcgen.GetPaperQuestionByIDRow(r)))
		latexRows = append(latexRows, figsql.ListPaperQuestionsByPaperIDRow{
			ID: r.ID, OrderIndex: r.OrderIndex, No: r.No,
			StemLatex: r.StemLatex, OptionsJson: r.OptionsJson,
			StructuredOptions: r.StructuredOptions, OptionLayout: r.OptionLayout,
			Parts: r.Parts, AnswerLatex: r.AnswerLatex, AnalysisLatex: r.AnalysisLatex,
			FigureTikz: r.FigureTikz, FigureCaption: r.FigureCaption,
		})
	}
	fullLatex := figures.RenderPaperFullLatex(title, latexRows)

	savedQIDs := sortedSetKeys(savedQIDSet)
	if s.riverClient != nil && len(savedQIDs) > 0 {
		if _, err := s.riverClient.InsertTx(opCtx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQIDs, PaperID: paperID, OwnerID: ownerID,
		}, nil); err != nil {
			return sqlcgen.Paper{}, nil, "", err
		}
	}

	if err := assertNotAborted(reqCtx, opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return sqlcgen.Paper{}, nil, "", err
	}
	if err := tx.Commit(opCtx); err != nil {
		return sqlcgen.Paper{}, nil, "", err
	}
	for i := range plans {
		parsedQs[i].figureUnknown = plans[i].status == "incomplete"
	}
	return savedPaper, savedByOrder, fullLatex, nil
}
