package extract

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func (w *ExtractPaperWorker) persistDocumentPagesOnlyForRun(
	ctx context.Context,
	paperID, runID, procToken string,
	pages []renderedPageAsset,
) error {
	tx, err := w.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := sqlcgen.New(tx)
	live, err := qtx.LockPaperByID(ctx, paperID)
	if err != nil {
		return err
	}
	owned, oerr := checkPaperRunOwnershipTx(ctx, tx, live.ID, runID, procToken)
	if oerr != nil {
		return oerr
	}
	if !owned {
		return errExtractRunSuperseded
	}
	if _, err := upsertPaperDocPagesTx(ctx, qtx, paperID, pages, nextMonotonicTime(live.UpdatedAt)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func upsertPaperDocPagesTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string, pages []renderedPageAsset, at time.Time) (map[int32]string, error) {
	existing, err := qtx.ListDocumentPagesByPaper(ctx, paperID)
	if err != nil {
		return nil, err
	}
	kept := make(map[int32]bool, len(pages))
	idByIndex := make(map[int32]string, len(pages))
	for _, p := range pages {
		kept[p.PageIndex] = true
		dp, err := qtx.UpsertDocumentPage(ctx, sqlcgen.UpsertDocumentPageParams{
			ID:               figures.DocumentPageIDFor("paper", paperID, paperID, p.PageIndex),
			OwnerType:        "paper",
			OwnerID:          paperID,
			PageSetID:        paperID,
			PageIndex:        p.PageIndex,
			SourceFileIndex:  p.SourceFileIndex,
			SourcePageNo:     p.SourcePageNo,
			PrintedPageLabel: "",
			WidthPx:          p.WidthPx,
			HeightPx:         p.HeightPx,
			RotationDeg:      p.RotationDeg,
			PdfMatrix:        p.PDFMatrix,
			FullImageKey:     p.FullImageKey,
			PreviewImageKey:  p.PreviewImageKey,
			CreatedAt:        at,
		})
		if err != nil {
			return nil, err
		}
		idByIndex[p.PageIndex] = dp.ID
	}
	var staleIDs []string
	for _, ex := range existing {
		if !kept[ex.PageIndex] {
			staleIDs = append(staleIDs, ex.ID)
		}
	}
	sort.Strings(staleIDs)
	for _, sid := range staleIDs {
		if err := qtx.DeleteDocumentPageByID(ctx, sid); err != nil {
			return nil, err
		}
	}
	return idByIndex, nil
}

func persistQuestionSpatialRegionsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	slotID string,
	row ExtractedQuestionRow,
	docPageIDByIndex map[int32]string,
	stemFigKey *string,
	stemAudit *figures.QualityAudit,
	partCrops map[string]croppedFigureAsset,
	optCrops map[string]croppedFigureAsset,
	stamp time.Time,
) error {
	existing, err := qtx.ListSpatialRegionsByTarget(ctx, slotID)
	if err != nil {
		return err
	}
	kept := make(map[string]bool)

	upsertOne := func(targetType, subKey string, page int32, box [4]float64, rawPage *int, cropKey *string, cropMode, origin, status, note string, hasIR bool) error {
		dpID, ok := docPageIDByIndex[page]
		if !ok {
			return nil
		}
		id := figures.SpatialRegionIDFor(targetType, slotID, subKey)
		kept[id] = true
		bboxRaw, _ := json.Marshal(box)
		var rp *int32
		if rawPage != nil {
			v := int32(*rawPage)
			rp = &v
		} else {
			v := page
			rp = &v
		}
		var irVer *string
		if hasIR {
			v := "ir-v1"
			irVer = &v
		}
		if origin == "" {
			origin = "ai"
		}
		if status == "" {
			status = "unverified"
		}
		_, err := qtx.UpsertSpatialRegion(ctx, sqlcgen.UpsertSpatialRegionParams{
			ID: id, DocumentPageID: dpID, TargetType: targetType, TargetID: slotID, SubKey: subKey,
			BboxNorm: bboxRaw, RawReportedPage: rp, CropImageKey: cropKey, CropMode: cropMode,
			Origin: origin, VerificationStatus: status, VerificationNote: truncateErrMsg(note, 1000),
			DiagramIrVersion: irVer, CreatedAt: stamp, UpdatedAt: stamp,
		})
		return err
	}

	if row.FigureBBox != nil {
		pg := int32(1)
		if row.FigurePage != nil {
			pg = int32(*row.FigurePage)
		} else if row.StemPage != nil {
			pg = int32(*row.StemPage)
		}
		st, note := combineVerification(row.FigureVerificationStatus, row.FigureVerificationNote, stemAudit)
		if err := upsertOne("question_stem_figure", "", pg, *row.FigureBBox, row.RawReportedFigurePage, stemFigKey, "default", "ai", st, note, len(row.DiagramSpec) > 0); err != nil {
			return err
		}
	}
	for _, pf := range row.PartFigures {
		if pf.FigureBBox == nil {
			continue
		}
		pg := int32(1)
		if pf.FigurePage != nil {
			pg = int32(*pf.FigurePage)
		}
		sub := pf.PartID
		if sub == "" {
			sub = NormalizeQuestionNo(pf.PartNo)
		}
		var ck *string
		var qa *figures.QualityAudit
		if ca, ok := partCrops[sub]; ok {
			k := ca.Key
			ck = &k
			a := ca.Audit
			qa = &a
		}
		st, note := combineVerification(pf.VerificationStatus, pf.VerificationNote, qa)
		if err := upsertOne("part_figure", sub, pg, *pf.FigureBBox, pf.RawReportedPage, ck, "default", "ai", st, note, false); err != nil {
			return err
		}
	}
	recordedOptKeys := make(map[string]bool)
	for _, om := range row.OptionFigures {
		if om.FigureBBox == nil {
			continue
		}
		pg := int32(1)
		if om.FigurePage != nil {
			pg = int32(*om.FigurePage)
		}
		tt := "option_figure"
		sub := strings.ToUpper(om.OptionKey)
		if om.PartID != "" {
			tt = "part_option_figure"
			sub = om.PartID + ":" + sub
		}
		var ck *string
		var qa *figures.QualityAudit
		origin := "ai"
		mk := om.PartID + "::" + strings.ToUpper(om.OptionKey)
		recordedOptKeys[mk] = true
		if ca, ok := optCrops[mk]; ok {
			k := ca.Key
			ck = &k
			a := ca.Audit
			qa = &a
			if ca.Origin != "" {
				origin = ca.Origin
			}
		}
		st, note := combineVerification(om.VerificationStatus, om.VerificationNote, qa)
		if err := upsertOne(tt, sub, pg, *om.FigureBBox, om.RawReportedPage, ck, "option", origin, st, note, false); err != nil {
			return err
		}
	}
	// Persist auto_split option crops synthesized from in_stem_figure strips.
	var autoSplitKeys []string
	for mk, ca := range optCrops {
		if !recordedOptKeys[mk] && ca.Origin == "auto_split" && ca.BBox != nil {
			autoSplitKeys = append(autoSplitKeys, mk)
		}
	}
	sort.Strings(autoSplitKeys)
	for _, mk := range autoSplitKeys {
		ca := optCrops[mk]
		optKey := strings.TrimPrefix(mk, "::")
		k := ca.Key
		a := ca.Audit
		st, note := combineVerification("", "", &a)
		if err := upsertOne("option_figure", optKey, ca.Page, *ca.BBox, nil, &k, "option", "auto_split", st, note, false); err != nil {
			return err
		}
	}

	var stale []string
	for _, ex := range existing {
		if !kept[ex.ID] {
			stale = append(stale, ex.ID)
		}
	}
	sort.Strings(stale)
	for _, sid := range stale {
		if err := qtx.DeleteSpatialRegionByID(ctx, sid); err != nil {
			return err
		}
	}
	return nil
}

func combineVerification(spatialStatus, spatialNote string, audit *figures.QualityAudit) (string, string) {
	if spatialStatus == "page_mismatch_warning" || spatialStatus == "overlap_warning" {
		return spatialStatus, spatialNote
	}
	if audit != nil && audit.VerificationStatus != "" {
		return audit.VerificationStatus, audit.VerificationNote
	}
	if spatialStatus == "" {
		return "unverified", ""
	}
	return spatialStatus, spatialNote
}

func sortedSetKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sortedMapKeysInt32(m map[string]int32) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
