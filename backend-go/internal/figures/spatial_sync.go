package figures

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// SpatialCropMode maps the v2 stem mode to the spatial_regions CHECK enum.
func SpatialCropMode(mode string) string {
	if mode == pytools.CropStem {
		return "default"
	}
	return mode
}

func syncSpatialRegionsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperID string,
	updatedPQ sqlcgen.GetPaperQuestionViewRowRow,
	lockedPQs []sqlcgen.LockPaperQuestionsByIDsRow,
	req figureMutationReq,
	stamp time.Time,
) (*SpatialRegionView, *QualityAudit, error) {
	cleanupTargets := []string{updatedPQ.ID}
	if qid := strings.TrimSpace(updatedPQ.QuestionID); qid != "" && qid != updatedPQ.ID {
		cleanupTargets = append(cleanupTargets, qid)
	}

	if req.Mode == modeClearStem {
		if err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    cleanupTargets,
			TargetType: "question_stem_figure",
			Column4:    false,
			SubKey:     "",
		}); err != nil {
			return nil, nil, err
		}
		if err := pruneSiblingPaperSpatialRegionsTx(ctx, qtx, updatedPQ.ID, lockedPQs, "question_stem_figure", false, ""); err != nil {
			return nil, nil, err
		}
		return nil, nil, nil
	}

	if req.Mode == modeClearOption {
		targetType := "option_figure"
		subKey := req.OptionKey
		if req.PartID != "" {
			targetType = "part_option_figure"
			subKey = req.PartID + ":" + req.OptionKey
		}
		if err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    cleanupTargets,
			TargetType: targetType,
			Column4:    true,
			SubKey:     subKey,
		}); err != nil {
			return nil, nil, err
		}
		if err := pruneSiblingPaperSpatialRegionsTx(ctx, qtx, updatedPQ.ID, lockedPQs, targetType, true, subKey); err != nil {
			return nil, nil, err
		}
		if err := refreshOptionOverlapsOnPaperTx(ctx, qtx, paperID, targetType, cleanupTargets, req.PartID, stamp); err != nil {
			return nil, nil, err
		}
		return nil, nil, nil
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
			Column3:        cleanupTargets,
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

	// Remove legacy pool-question-keyed spatial_regions on this paper (M0-B R2 P0-4).
	if qid := strings.TrimSpace(updatedPQ.QuestionID); qid != "" && qid != updatedPQ.ID {
		if err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    paperID,
			Column2:    []string{qid},
			TargetType: targetType,
			Column4:    subKey != "",
			SubKey:     subKey,
		}); err != nil {
			return nil, nil, err
		}
	}

	// Prune stale spatial_regions on all sibling papers sharing this pool question (R2 P1-4).
	if err := pruneSiblingPaperSpatialRegionsTx(ctx, qtx, updatedPQ.ID, lockedPQs, targetType, subKey != "", subKey); err != nil {
		return nil, nil, err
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
		if err := pruneSiblingPaperSpatialRegionsTx(ctx, qtx, updatedPQ.ID, lockedPQs, "question_stem_figure", false, ""); err != nil {
			return nil, nil, err
		}
	}

	if req.Mode == modeRecropOption {
		if err := refreshOptionOverlapsOnPaperTx(ctx, qtx, paperID, targetType, cleanupTargets, req.PartID, stamp); err != nil {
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

// pruneSiblingPaperSpatialRegionsTx clears stale spatial_regions on sibling paper_items
// whose crops were replaced or cleared by a shared pool-question update.
func pruneSiblingPaperSpatialRegionsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	primaryPQID string,
	lockedPQs []sqlcgen.LockPaperQuestionsByIDsRow,
	targetType string,
	matchSubKey bool,
	subKey string,
) error {
	for _, pqRow := range lockedPQs {
		if pqRow.ID == primaryPQID {
			continue
		}
		targets := []string{pqRow.ID}
		if qid := strings.TrimSpace(pqRow.QuestionID); qid != "" && qid != pqRow.ID {
			targets = append(targets, qid)
		}
		if err := qtx.DeleteSpatialRegionsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsOnPaperParams{
			OwnerID:    pqRow.PaperID,
			Column2:    targets,
			TargetType: targetType,
			Column4:    matchSubKey,
			SubKey:     subKey,
		}); err != nil {
			return err
		}
	}
	return nil
}

// refreshOptionOverlapsOnPaperTx recalculates pairwise IoU among remaining same-page sibling options
// so resolving or deleting an overlapping option automatically clears sibling overlap_warning states.
func refreshOptionOverlapsOnPaperTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperID, targetType string,
	targets []string,
	partID string,
	stamp time.Time,
) error {
	rows, err := qtx.ListOptionRegionsOnPaperByTargets(ctx, sqlcgen.ListOptionRegionsOnPaperByTargetsParams{
		OwnerID:    paperID,
		TargetType: targetType,
		Column3:    targets,
	})
	if err != nil {
		return err
	}
	byPage := make(map[string][]sqlcgen.ListOptionRegionsOnPaperByTargetsRow)
	for _, row := range rows {
		if partID != "" && !strings.HasPrefix(row.SubKey, partID+":") {
			continue
		}
		byPage[row.DocumentPageID] = append(byPage[row.DocumentPageID], row)
	}

	for _, pageRows := range byPage {
		bboxes := make([][4]float64, len(pageRows))
		for i, r := range pageRows {
			bboxes[i] = parseBBoxJSON(r.BboxNorm)
		}
		for i, cur := range pageRows {
			var overlaps []OverlapFinding
			for j, other := range pageRows {
				if i == j || cur.SubKey == other.SubKey {
					continue
				}
				iou := ComputeBBoxIoU(bboxes[i], bboxes[j])
				if iou > optionOverlapIoUThresh {
					overlaps = append(overlaps, OverlapFinding{
						OtherSubKey: other.SubKey,
						IoU:         math.Round(iou*1000) / 1000,
					})
				}
			}
			clipNote := extractClippedNote(cur.VerificationNote)
			nextStatus, nextNote := composeVerificationState(overlaps, clipNote)
			if nextStatus != cur.VerificationStatus || nextNote != cur.VerificationNote {
				if err := qtx.UpdateSpatialRegionVerification(ctx, sqlcgen.UpdateSpatialRegionVerificationParams{
					ID:                 cur.ID,
					VerificationStatus: nextStatus,
					VerificationNote:   nextNote,
					UpdatedAt:          stamp,
				}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func extractClippedNote(note string) string {
	for _, seg := range strings.Split(note, "；") {
		s := strings.TrimSpace(seg)
		if strings.Contains(s, "截断") {
			return s
		}
	}
	return ""
}

func composeVerificationState(overlaps []OverlapFinding, clipNote string) (string, string) {
	var notes []string
	status := "verified"
	if len(overlaps) > 0 {
		status = "overlap_warning"
		parts := make([]string, 0, len(overlaps))
		for _, ov := range overlaps {
			parts = append(parts, fmt.Sprintf("%s（IoU=%.1f%%）", ov.OtherSubKey, ov.IoU*100))
		}
		notes = append(notes, fmt.Sprintf("选区与相邻选项 %s 存在重叠，建议微调框选范围", strings.Join(parts, "、")))
	}
	if clipNote != "" {
		if status == "verified" {
			status = "clipped_warning"
		}
		notes = append(notes, clipNote)
	}
	return status, strings.Join(notes, "；")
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
		return assets.ErrBadRequest("expectedUpdatedAt 时间格式无效")
	}
	if !parsed.UTC().Truncate(time.Millisecond).Equal(actual.UTC().Truncate(time.Millisecond)) {
		return assets.ErrPreconditionFailed("试卷题目已被更新，请刷新后重试")
	}
	return nil
}

func sortedKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
