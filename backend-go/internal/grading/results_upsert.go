package grading

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const maxSliceBytes int64 = 16 * 1024 * 1024

func upsertQuestionResultTx(ctx context.Context, q *sqlcgen.Queries, r sqlcgen.QuestionResult) (sqlcgen.QuestionResult, error) {
	if isNullJSON(r.Pages) {
		r.Pages = []byte("[]")
	}
	if isNullJSON(r.AnswerRegions) {
		r.AnswerRegions = []byte("[]")
	}
	if isNullJSON(r.PartResults) {
		r.PartResults = []byte("[]")
	}
	if isNullJSON(r.StudentSteps) {
		r.StudentSteps = []byte("[]")
	}
	if isNullJSON(r.StepScores) {
		r.StepScores = []byte("[]")
	}
	return q.UpsertQuestionResult(ctx, sqlcgen.UpsertQuestionResultParams{
		ID:                   r.ID,
		SubmissionID:         r.SubmissionID,
		PaperQuestionID:      r.PaperQuestionID,
		QuestionID:           r.QuestionID,
		PaperItemID:          r.PaperItemID,
		OrderIndex:           r.OrderIndex,
		QuestionNo:           r.QuestionNo,
		Page:                 r.Page,
		Pages:                r.Pages,
		AnchorY:              r.AnchorY,
		Verdict:              r.Verdict,
		Score:                r.Score,
		MaxScore:             r.MaxScore,
		Status:               r.Status,
		StudentAnswerLatex:   r.StudentAnswerLatex,
		SelectedOption:       r.SelectedOption,
		AnswerRegions:        r.AnswerRegions,
		AnswerSliceKey:       r.AnswerSliceKey,
		PartResults:          r.PartResults,
		Comment:              r.Comment,
		WrongExcerptLatex:    r.WrongExcerptLatex,
		StudentSteps:         r.StudentSteps,
		StepScores:           r.StepScores,
		StepScoresOverridden: r.StepScoresOverridden,
		ErrorTag:             r.ErrorTag,
		TeacherOverridden:    r.TeacherOverridden,
		AiMeta:               r.AiMeta,
		RegradeOptions:       r.RegradeOptions,
		Recheck:              r.Recheck,
		UpdatedAt:            r.UpdatedAt,
	})
}

func shortSpatialSHA(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x1f")))
	return hex.EncodeToString(sum[:])[:32]
}

func documentPageIDFor(ownerType, ownerID, pageSetID string, pageIndex int) string {
	return "dp_" + shortSpatialSHA(ownerType, ownerID, pageSetID, strconv.Itoa(pageIndex))
}

func spatialRegionIDFor(targetType, targetID, subKey string) string {
	return "sr_" + shortSpatialSHA(targetType, targetID, subKey)
}

func syncAnswerSpatialRegionsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	sub sqlcgen.Submission,
	resultID string,
	regions []AnswerRegion,
	sliceKey *string,
	at time.Time,
) error {
	existing, err := q.ListSpatialRegionsByTargetID(ctx, resultID)
	if err != nil {
		return err
	}
	if len(regions) == 0 {
		if len(existing) > 0 {
			return q.DeleteSpatialRegionsByTargetID(ctx, resultID)
		}
		return nil
	}
	setID := sub.ID
	if sub.RenderedPageSetID != nil && *sub.RenderedPageSetID != "" {
		setID = *sub.RenderedPageSetID
	}
	docPages, err := q.ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: sub.ID, PageSetID: setID,
	})
	if err != nil {
		return err
	}
	pageByIdx := make(map[int]string, len(docPages))
	for _, dp := range docPages {
		pageByIdx[int(dp.PageIndex)] = dp.ID
	}

	keepIDs := make(map[string]bool, len(regions))
	for idx, reg := range regions {
		dpID, ok := pageByIdx[reg.Page]
		if !ok {
			dp, err := q.UpsertDocumentPage(ctx, sqlcgen.UpsertDocumentPageParams{
				ID:               documentPageIDFor("submission", sub.ID, setID, reg.Page),
				OwnerType:        "submission",
				OwnerID:          sub.ID,
				PageSetID:        setID,
				PageIndex:        int32(reg.Page),
				SourceFileIndex:  0,
				SourcePageNo:     int32(reg.Page),
				PrintedPageLabel: "",
				WidthPx:          1600,
				HeightPx:         2200,
				RotationDeg:      0,
				FullImageKey:     pageStorageKey("submission", setID, reg.Page, "full"),
				PreviewImageKey:  pageStorageKey("submission", setID, reg.Page, "preview"),
				CreatedAt:        at,
			})
			if err != nil {
				return err
			}
			dpID = dp.ID
			pageByIdx[reg.Page] = dpID
		}
		targetType := "answer_work"
		if reg.Kind == "annotated_figure" {
			targetType = "annotated_figure"
		}
		subKey := strconv.Itoa(idx)
		srID := spatialRegionIDFor(targetType, resultID, subKey)
		origin := "ai"
		if reg.Source == "teacher" {
			origin = "teacher_manual"
		}
		verStatus := "unverified"
		if reg.Source == "teacher" {
			verStatus = "verified"
		}
		rawPage := int32(reg.Page)
		if _, err := q.UpsertSpatialRegion(ctx, sqlcgen.UpsertSpatialRegionParams{
			ID:                 srID,
			DocumentPageID:     dpID,
			TargetType:         targetType,
			TargetID:           resultID,
			SubKey:             subKey,
			BboxNorm:           mustJSON(reg.BBox),
			RawReportedPage:    &rawPage,
			CropImageKey:       sliceKey,
			CropMode:           "answer_slice",
			Origin:             origin,
			VerificationStatus: verStatus,
			VerificationNote:   safeTruncateCodePoints(reg.Warning, 1000),
			CreatedAt:          at,
			UpdatedAt:          at,
		}); err != nil {
			return err
		}
		keepIDs[srID] = true
	}
	var stale []string
	for _, ex := range existing {
		if !keepIDs[ex.ID] {
			stale = append(stale, ex.ID)
		}
	}
	if len(stale) > 0 {
		sort.Strings(stale)
		return q.DeleteSpatialRegionsByIDs(ctx, stale)
	}
	return nil
}

func (s *Service) cropAnswerSlice(
	ctx context.Context,
	sub sqlcgen.Submission,
	regions []AnswerRegion,
	regionIndex *int,
	anchorY *float64,
	anchorPage int,
	padRatio *float64,
	minPadPx *int,
) ([]byte, error) {
	if s.store == nil || s.pyTools == nil || s.workDir == "" {
		return nil, nil
	}
	effective := regions
	if regionIndex != nil {
		if *regionIndex < 0 || *regionIndex >= len(regions) {
			return nil, nil
		}
		effective = []AnswerRegion{regions[*regionIndex]}
	}
	if len(effective) == 0 && anchorY != nil && anchorPage >= 1 {
		y1 := max(0.0, *anchorY-120)
		y2 := min(1000.0, *anchorY+160)
		if y2 > y1+10 {
			effective = []AnswerRegion{{Page: anchorPage, BBox: [4]float64{20, y1, 980, y2}, Kind: "work"}}
		}
	}
	if len(effective) == 0 {
		return nil, nil
	}
	setID := sub.ID
	if sub.RenderedPageSetID != nil && *sub.RenderedPageSetID != "" {
		setID = *sub.RenderedPageSetID
	}
	pyRegs := make([]pytools.AnswerSliceRegion, 0, len(effective))
	for _, reg := range effective {
		srcKey, ok := s.resolveExistingPageKey(ctx, setID, reg.Page)
		if !ok {
			continue
		}
		kind := reg.Kind
		if kind == "" {
			kind = "work"
		}
		pyRegs = append(pyRegs, pytools.AnswerSliceRegion{
			SourceKey:  srcKey,
			SourceRoot: "data",
			BBox:       reg.BBox,
			Kind:       kind,
		})
	}
	if len(pyRegs) == 0 {
		return nil, nil
	}
	outRel := fmt.Sprintf("slices/%s-%s.webp", sub.ID, uuid.NewString())
	defer assets.RemoveWorkPath(s.workDir, outRel, false, s.logger)
	quality := 84
	maxW := 1600
	maxRegs := 20
	resp, err := s.pyTools.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:    "answer_slice",
		SourceRoot:   "data",
		OutputRelKey: outRel,
		Regions:      pyRegs,
		PaddingRatio: padRatio,
		MinPadPx:     minPadPx,
		MaxWidth:     &maxW,
		MaxRegions:   &maxRegs,
		OutputFormat: "webp",
		Quality:      &quality,
	})
	if err != nil {
		return nil, err
	}
	if resp.OutputRelPath == "" {
		return nil, nil
	}
	data, err := assets.ReadWorkFileLimited(s.workDir, outRel, resp.OutputRelPath, true, maxSliceBytes)
	if err != nil {
		return nil, err
	}
	return data, nil
}

func (s *Service) resolveExistingPageKey(ctx context.Context, setID string, pageNum int) (string, bool) {
	for _, res := range []string{"full", "preview"} {
		key := pageStorageKey("submission", setID, pageNum, res)
		if _, err := s.store.Get(ctx, key, 16*1024*1024); err == nil {
			return key, true
		} else if !errors.Is(err, storage.ErrNotFound) {
			return key, true
		}
	}
	return "", false
}
