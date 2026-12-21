package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func (w *ExtractPaperWorker) persistExtractedPaperTx(
	ctx context.Context,
	claimed sqlcgen.ClaimPaperForExtractionRow,
	pages []renderedPageAsset,
	rows []ExtractedQuestionRow,
	crops cropBundle,
) (sqlcgen.CompletePaperExtractionRow, int, error) {
	tx, err := w.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := sqlcgen.New(tx)

	// 1. Global lock hierarchy: papers -> questions (COLLATE "C" ASC).
	live, err := qtx.LockPaperByID(ctx, claimed.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	if live.Status != "extracting" {
		return sqlcgen.CompletePaperExtractionRow{}, 0, errors.New("paper is no longer in extracting state")
	}
	stamp := nextMonotonicTime(live.UpdatedAt)

	docPageIDByIndex, err := upsertPaperDocPagesTx(ctx, qtx, live.ID, pages, stamp)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	oldPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	oldItems, err := qtx.ListPaperItemsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	oldPQByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(oldPQs))
	oldItemByID := make(map[string]sqlcgen.PaperItem, len(oldItems))
	preLockQSet := make(map[string]struct{})
	for _, pq := range oldPQs {
		oldPQByNorm[NormalizeQuestionNo(pq.No)] = pq
		if pq.QuestionID != nil && *pq.QuestionID != "" {
			preLockQSet[*pq.QuestionID] = struct{}{}
		}
	}
	for _, it := range oldItems {
		oldItemByID[it.ID] = it
		preLockQSet[it.QuestionID] = struct{}{}
	}
	preLockQIDs := sortedSetKeys(preLockQSet)
	lockedPoolByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(preLockQIDs))
	if len(preLockQIDs) > 0 {
		lockedQs, lerr := qtx.LockQuestionsByIDs(ctx, preLockQIDs)
		if lerr != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, lerr
		}
		for _, lq := range lockedQs {
			lockedPoolByID[lq.ID] = lq
		}
	}

	poolStatus := "verified"
	if live.SourceKind == "draft" {
		poolStatus = "candidate"
	}
	keptSlots := make(map[string]bool, len(rows))
	usageDec := make(map[string]int32)
	var savedQuestionIDs []string
	var latexRows []figsql.ListPaperQuestionsByPaperIDRow

	for orderIdx, row := range rows {
		normNo := NormalizeQuestionNo(row.No)
		prevPQ, hadPrev := oldPQByNorm[normNo]
		delete(oldPQByNorm, normNo)

		slotID := uuid.NewString()
		if hadPrev {
			slotID = prevPQ.ID
		}
		keptSlots[slotID] = true

		// Bind cropped keys into stem, parts, and options.
		var stemFigKey *string
		var stemAudit *figures.QualityAudit
		if ca, ok := crops.StemByNormNo[normNo]; ok {
			k := ca.Key
			stemFigKey = &k
			a := ca.Audit
			stemAudit = &a
		}
		optCrops := crops.OptByNormNo[normNo]
		partCrops := crops.PartByNormNo[normNo]

		nextOpts := make([]figures.StructuredOption, len(row.StructuredOptions))
		for i, o := range row.StructuredOptions {
			nextOpts[i] = o
			if optCrops != nil {
				if ca, ok := optCrops["::"+strings.ToUpper(o.Key)]; ok {
					k := ca.Key
					nextOpts[i].FigureImageKey = &k
				}
			}
		}
		nextParts := make([]figures.QuestionPart, len(row.Parts))
		for i, p := range row.Parts {
			nextParts[i] = p
			if partCrops != nil {
				if ca, ok := partCrops[p.ID]; ok {
					k := ca.Key
					nextParts[i].FigureImageKey = &k
				} else if ca, ok := partCrops[NormalizeQuestionNo(p.PartNo)]; ok {
					k := ca.Key
					nextParts[i].FigureImageKey = &k
				}
			}
			nextParts[i].StructuredOptions = make([]figures.StructuredOption, len(p.StructuredOptions))
			for j, po := range p.StructuredOptions {
				nextParts[i].StructuredOptions[j] = po
				if optCrops != nil {
					if ca, ok := optCrops[p.ID+"::"+strings.ToUpper(po.Key)]; ok {
						k := ca.Key
						nextParts[i].StructuredOptions[j].FigureImageKey = &k
					}
				}
			}
		}

		// Determine pool question ID (reuse exclusive usageCount<=1 question or create fresh).
		var resolvedQID string
		var prevCreatedAt = stamp
		if hadPrev && prevPQ.QuestionID != nil && *prevPQ.QuestionID != "" {
			if lq, ok := lockedPoolByID[*prevPQ.QuestionID]; ok && lq.UsageCount <= 1 {
				resolvedQID = lq.ID
				prevCreatedAt = lq.CreatedAt
			} else if ok {
				usageDec[lq.ID]++
				resolvedQID = uuid.NewString()
			} else {
				resolvedQID = uuid.NewString()
			}
		} else {
			resolvedQID = uuid.NewString()
		}

		optsJSONRaw, _ := json.Marshal(row.OptionsJson)
		structOptsRaw, _ := json.Marshal(nextOpts)
		partsRaw, _ := json.Marshal(nextParts)
		kpsRaw, _ := json.Marshal(row.KnowledgePoints)
		rubricRaw, _ := json.Marshal(row.Rubric)
		var diagSpecRaw []byte
		if len(row.DiagramSpec) > 0 {
			diagSpecRaw, _ = json.Marshal(row.DiagramSpec)
		}
		fp := figures.ComputeQuestionFingerprint(row.Kind, row.StemLatex, nextOpts, row.OptionsJson, nextParts)
		figMode := row.FigureMode
		if row.FigureSvg != nil && *row.FigureSvg != "" && figMode == "svg" {
			figMode = "svg"
		} else if figMode == "" {
			figMode = "auto"
		}

		savedQ, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: resolvedQID, OwnerID: live.OwnerID, PoolStatus: poolStatus, Subject: live.Subject,
			Kind: row.Kind, DefaultMaxScore: row.MaxScore, StemLatex: row.StemLatex,
			OptionsJson: optsJSONRaw, StructuredOptions: structOptsRaw, OptionLayout: row.OptionLayout,
			Parts: partsRaw, AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex,
			AnswerSource: row.AnswerSource, FigureKind: row.FigureKind, DiagramSpec: diagSpecRaw,
			FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz, FigureCaption: row.FigureCaption,
			FigureImageKey: stemFigKey, FigureMode: figMode, KnowledgePoints: kpsRaw, Rubric: rubricRaw,
			ContentFingerprint: fp, VariantOfID: nil, UsageCount: 1,
			NormalizedText: row.NormalizedText, EmbeddingSpace: "", CreatedAt: prevCreatedAt, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert question %s: %w", row.No, err)
		}
		savedQuestionIDs = append(savedQuestionIDs, savedQ.ID)

		if err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: slotID, PaperID: live.ID, QuestionID: savedQ.ID, OwnerID: live.OwnerID,
			OrderIndex: int32(orderIdx), No: row.No, MaxScore: row.MaxScore,
			CreatedAt: prevCreatedAt, UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert paper_item %s: %w", row.No, err)
		}

		qidPtr := savedQ.ID
		savedPQ, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: slotID, PaperID: live.ID, OwnerID: live.OwnerID, QuestionID: &qidPtr,
			OrderIndex: int32(orderIdx), No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
			StemLatex: row.StemLatex, OptionsJson: optsJSONRaw, StructuredOptions: structOptsRaw,
			OptionLayout: row.OptionLayout, Parts: partsRaw, AnswerLatex: row.AnswerLatex,
			AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource, FigureKind: row.FigureKind,
			DiagramSpec: diagSpecRaw, FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz,
			FigureCaption: row.FigureCaption, FigureImageKey: stemFigKey, FigureMode: figMode,
			KnowledgePoints: kpsRaw, Rubric: rubricRaw, NormalizedText: row.NormalizedText,
			EmbeddingSpace: "", CreatedAt: prevCreatedAt, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert paper_question %s: %w", row.No, err)
		}
		latexRows = append(latexRows, figsql.ListPaperQuestionsByPaperIDRow{
			ID: savedPQ.ID, OrderIndex: savedPQ.OrderIndex, No: savedPQ.No,
			StemLatex: savedPQ.StemLatex, OptionsJson: savedPQ.OptionsJson,
			StructuredOptions: savedPQ.StructuredOptions, OptionLayout: savedPQ.OptionLayout,
			Parts: savedPQ.Parts, AnswerLatex: savedPQ.AnswerLatex, AnalysisLatex: savedPQ.AnalysisLatex,
			FigureTikz: savedPQ.FigureTikz, FigureCaption: savedPQ.FigureCaption,
		})

		if err := persistQuestionSpatialRegionsTx(ctx, qtx, slotID, row, docPageIDByIndex, stemFigKey, stemAudit, partCrops, optCrops, stamp); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}

	// Clean up removed questions & paper_items in sorted COLLATE "C" order.
	var dropSpatialTargets []string
	var removedPQIDs []string
	for _, oldPQ := range oldPQByNorm {
		removedPQIDs = append(removedPQIDs, oldPQ.ID)
		dropSpatialTargets = append(dropSpatialTargets, oldPQ.ID)
		if oldPQ.QuestionID != nil && *oldPQ.QuestionID != "" {
			dropSpatialTargets = append(dropSpatialTargets, *oldPQ.QuestionID)
			usageDec[*oldPQ.QuestionID]++
		}
	}
	sort.Strings(removedPQIDs)
	for _, id := range removedPQIDs {
		if err := qtx.DeletePaperItemByID(ctx, id); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
		if err := qtx.DeletePaperQuestionByID(ctx, id); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}
	for id, it := range oldItemByID {
		if !keptSlots[id] {
			usageDec[it.QuestionID]++
			_ = qtx.DeletePaperItemByID(ctx, id)
		}
	}
	if len(dropSpatialTargets) > 0 {
		if err := qtx.DeleteSpatialRegionsForTargetsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsForTargetsOnPaperParams{
			OwnerID: live.ID, Column2: dropSpatialTargets,
		}); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}
	for _, qid := range sortedMapKeysInt32(usageDec) {
		if lq, ok := lockedPoolByID[qid]; ok {
			nextUsage := max(int32(0), lq.UsageCount-usageDec[qid])
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: qid, UsageCount: nextUsage, UpdatedAt: stamp,
			}); err != nil {
				return sqlcgen.CompletePaperExtractionRow{}, 0, err
			}
		}
	}

	fullLatex := figures.RenderPaperFullLatex(live.Title, latexRows)
	completed, err := qtx.CompletePaperExtraction(ctx, sqlcgen.CompletePaperExtractionParams{
		ID: live.ID, PageCount: int32(len(pages)), ProgressText: "提取完成", FullLatex: fullLatex, UpdatedAt: stamp,
	})
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	// Atomically enqueue index_vectors River job inside the SAME DB transaction!
	if w.RiverClient != nil && len(savedQuestionIDs) > 0 {
		if _, err := w.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQuestionIDs,
			PaperID:     live.ID,
			OwnerID:     live.OwnerID,
		}, nil); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("enqueue index_vectors tx: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	return completed, len(savedQuestionIDs), nil
}
