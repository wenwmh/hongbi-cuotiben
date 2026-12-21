package figures

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func syncSpatialRegionsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperID string,
	updatedPQ sqlcgen.UpdatePaperQuestionFigureFieldsRow,
	req figureMutationReq,
	stamp time.Time,
) (*SpatialRegionView, *QualityAudit, error) {
	cleanupTargets := []string{updatedPQ.ID}
	if qid := derefTrim(updatedPQ.QuestionID); qid != "" && qid != updatedPQ.ID {
		cleanupTargets = append(cleanupTargets, qid)
	}

	if req.Mode == modeClearStem {
		err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    cleanupTargets,
			TargetType: "question_stem_figure",
			Column4:    false,
			SubKey:     "",
		})
		return nil, nil, err
	}

	if req.Mode == modeClearOption {
		targetType := "option_figure"
		subKey := req.OptionKey
		if req.PartID != "" {
			targetType = "part_option_figure"
			subKey = req.PartID + ":" + req.OptionKey
		}
		err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    cleanupTargets,
			TargetType: targetType,
			Column4:    true,
			SubKey:     subKey,
		})
		return nil, nil, err
	}

	pageIdx := int32(req.PageNum)
	wPx := int32(max(1, req.PageWidthPx))
	hPx := int32(max(1, req.PageHeightPx))
	docPage, err := qtx.UpsertDocumentPage(ctx, sqlcgen.UpsertDocumentPageParams{
		ID:               DocumentPageIDFor("paper", paperID, paperID, pageIdx),
		OwnerType:        "paper",
		OwnerID:          paperID,
		PageSetID:        paperID,
		PageIndex:        pageIdx,
		SourceFileIndex:  0,
		SourcePageNo:     pageIdx,
		PrintedPageLabel: "",
		WidthPx:          wPx,
		HeightPx:         hPx,
		RotationDeg:      0,
		PdfMatrix:        nil,
		FullImageKey:     pageKey("paper", paperID, req.PageNum, "full"),
		PreviewImageKey:  pageKey("paper", paperID, req.PageNum, "preview"),
		CreatedAt:        stamp,
	})
	if err != nil {
		return nil, nil, err
	}

	targetType := "question_stem_figure"
	subKey := ""
	cropMode := req.CropMode
	if cropMode == "" {
		cropMode = "raw_manual"
	}
	var siblings []SiblingRegionBBox
	if req.Mode == modeRecropOption {
		cropMode = "option"
		if req.PartID != "" {
			targetType = "part_option_figure"
			subKey = req.PartID + ":" + req.OptionKey
		} else {
			targetType = "option_figure"
			subKey = req.OptionKey
		}
		sibRows, err := qtx.ListSiblingRegionsOnPage(ctx, sqlcgen.ListSiblingRegionsOnPageParams{
			DocumentPageID: docPage.ID,
			TargetType:     targetType,
			TargetID:       updatedPQ.ID,
			SubKey:         subKey,
		})
		if err != nil {
			return nil, nil, err
		}
		for _, sib := range sibRows {
			if req.PartID != "" && !strings.HasPrefix(sib.SubKey, req.PartID+":") {
				continue
			}
			siblings = append(siblings, SiblingRegionBBox{
				SubKey:   sib.SubKey,
				BBoxNorm: parseBBoxJSON(sib.BboxNorm),
			})
		}
	}

	audit := AuditCroppedFigure(req.CroppedBytes, req.BBox, subKey, siblings)
	bboxJSON, _ := json.Marshal(req.BBox)
	cropKey := req.NextKey

	sr, err := qtx.UpsertSpatialRegion(ctx, sqlcgen.UpsertSpatialRegionParams{
		ID:                 SpatialRegionIDFor(targetType, updatedPQ.ID, subKey),
		DocumentPageID:     docPage.ID,
		TargetType:         targetType,
		TargetID:           updatedPQ.ID,
		SubKey:             subKey,
		BboxNorm:           bboxJSON,
		RawReportedPage:    &pageIdx,
		CropImageKey:       &cropKey,
		CropMode:           cropMode,
		Origin:             "teacher_manual",
		VerificationStatus: audit.VerificationStatus,
		VerificationNote:   audit.VerificationNote,
		DiagramIrVersion:   nil,
		RedrawQualityScore: nil,
		CreatedAt:          stamp,
		UpdatedAt:          stamp,
	})
	if err != nil {
		return nil, nil, err
	}

	// Remove legacy pool-question-keyed spatial_regions on this paper (M0-B R2 P0-4)
	if qid := derefTrim(updatedPQ.QuestionID); qid != "" && qid != updatedPQ.ID {
		_ = qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    []string{qid},
			TargetType: targetType,
			Column4:    subKey != "",
			SubKey:     subKey,
		})
	}
	if req.Mode == modeRecropOption && req.ClearStemFigure {
		if err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    cleanupTargets,
			TargetType: "question_stem_figure",
			Column4:    false,
			SubKey:     "",
		}); err != nil {
			return nil, nil, err
		}
	}

	srView := toSpatialRegionView(sr)
	srView.PageIndex = docPage.PageIndex
	srView.PageWidthPx = docPage.WidthPx
	srView.PageHeightPx = docPage.HeightPx
	srView.PageFullKey = docPage.FullImageKey
	srView.PagePreviewKey = docPage.PreviewImageKey
	return &srView, &audit, nil
}

func nextUpdatedAt(prevs ...time.Time) time.Time {
	now := time.Now().UTC().Truncate(time.Millisecond)
	maxPrev := time.Time{}
	for _, t := range prevs {
		tu := t.UTC().Truncate(time.Millisecond)
		if tu.After(maxPrev) {
			maxPrev = tu
		}
	}
	if !maxPrev.IsZero() && !now.After(maxPrev) {
		return maxPrev.Add(time.Millisecond)
	}
	return now
}

func assertExpectedUpdatedAt(expected string, actual time.Time) error {
	expected = strings.TrimSpace(expected)
	if expected == "" {
		return nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, expected)
	if err != nil {
		return httpx.ErrBadRequest("expectedUpdatedAt 时间格式无效")
	}
	if !parsed.UTC().Truncate(time.Millisecond).Equal(actual.UTC().Truncate(time.Millisecond)) {
		return httpx.ErrPreconditionFailed("试卷题目已被更新，请刷新后重试")
	}
	return nil
}

func sortedKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out) // Bytewise UTF-8 lexicographical order matches PostgreSQL COLLATE "C"
	return out
}
