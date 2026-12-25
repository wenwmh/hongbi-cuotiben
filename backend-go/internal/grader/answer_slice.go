package grader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	maxAnswerSliceBytes = 8 * 1024 * 1024
	maxCroppedFigBytes  = 8 * 1024 * 1024
)

var reSafeKeySeg = regexp.MustCompile(`[^a-zA-Z0-9_-]`)

func safeKeySegment(raw string) string {
	s := reSafeKeySeg.ReplaceAllString(raw, "_")
	if len(s) > 32 {
		s = s[:32]
	}
	if s == "" {
		return "q"
	}
	return s
}

func BuildAnswerSliceKey(submissionID, questionNo string) string {
	return fmt.Sprintf("submissions/%s/slices/%s-%s.webp", submissionID, safeKeySegment(questionNo), uuid.NewString())
}

func ShouldPersistAnswerSlice(verdict, status string, hasPositionWarning, hasTeacherRegion bool) bool {
	return verdict != "correct" || status == "needs_review" || hasPositionWarning || hasTeacherRegion
}

func BuildAnswerSliceURL(resultID string, answerSliceKey *string, hasRegions bool, anchorY *float64, updatedAt string) *string {
	hasKey := answerSliceKey != nil && *answerSliceKey != ""
	if !hasKey && !hasRegions && anchorY == nil {
		return nil
	}
	ver := updatedAt
	if hasKey {
		ver = *answerSliceKey
	}
	u := "/api/results/" + url.PathEscape(resultID) + "/slice"
	if ver != "" {
		u += "?v=" + url.QueryEscape(ver)
	}
	return &u
}

func CropAnswerSliceZeroCopy(
	ctx context.Context,
	py *pytools.Client,
	store storage.Store,
	workDir string,
	pageKeys map[int]string,
	regions []AnswerRegion,
	fallbackPage int,
	anchorY *float64,
	destKey string,
	logger *slog.Logger,
) (bool, error) {
	if py == nil || store == nil || workDir == "" {
		return false, nil
	}
	effRegions := append([]AnswerRegion(nil), regions...)
	if len(effRegions) == 0 && anchorY != nil {
		effRegions = []AnswerRegion{SynthesizeClampedAnchorRegion(max(1, fallbackPage), *anchorY, false, nil)}
	}
	if len(effRegions) == 0 {
		return false, nil
	}
	var pyRegs []pytools.AnswerSliceRegion
	for _, rg := range effRegions {
		srcKey := pageKeys[rg.Page]
		if srcKey == "" {
			continue
		}
		kind := rg.Kind
		if kind != "annotated_figure" {
			kind = "work"
		}
		pyRegs = append(pyRegs, pytools.AnswerSliceRegion{
			SourceKey:  srcKey,
			SourceRoot: "data",
			BBox:       rg.BBox,
			Kind:       kind,
		})
		if len(pyRegs) >= 20 {
			break
		}
	}
	if len(pyRegs) == 0 {
		return false, nil
	}
	outRel := filepath.ToSlash(filepath.Join("slices", uuid.NewString()+".webp"))
	defer assets.RemoveWorkPath(workDir, outRel, false, logger)

	maxW := 1400
	quality := 82
	resp, err := py.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:    "answer_slice",
		OutputRelKey: outRel,
		Regions:      pyRegs,
		MaxWidth:     &maxW,
		OutputFormat: "webp",
		Quality:      &quality,
	})
	if err != nil {
		return false, err
	}
	data, err := assets.ReadWorkFileLimited(workDir, outRel, resp.OutputRelPath, true, maxAnswerSliceBytes)
	if err != nil || len(data) == 0 {
		return false, err
	}
	if err := store.Put(ctx, destKey, data); err != nil {
		return false, err
	}
	return true, nil
}

func CropFigureZeroCopy(
	ctx context.Context,
	py *pytools.Client,
	store storage.Store,
	workDir string,
	srcKey string,
	bbox [4]float64,
	destKey string,
	logger *slog.Logger,
) (bool, error) {
	if py == nil || store == nil || workDir == "" || srcKey == "" {
		return false, nil
	}
	outRel := filepath.ToSlash(filepath.Join("crops", uuid.NewString()+".jpg"))
	defer assets.RemoveWorkPath(workDir, outRel, false, logger)
	cleanBg := true
	stripEdges := true
	resp, err := py.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:       "figure_crop",
		SourceKey:       srcKey,
		SourceRoot:      "data",
		OutputRelKey:    outRel,
		BBox:            &bbox,
		Mode:            "default",
		CleanBackground: &cleanBg,
		StripStrayEdges: &stripEdges,
	})
	if err != nil {
		return false, err
	}
	data, err := assets.ReadWorkFileLimited(workDir, outRel, resp.OutputRelPath, true, maxCroppedFigBytes)
	if err != nil || len(data) == 0 {
		return false, err
	}
	if err := store.Put(ctx, destKey, data); err != nil {
		return false, err
	}
	return true, nil
}

func shortSpatialSHA(parts ...string) string {
	h := sha256.Sum256([]byte(strings.Join(parts, "\x1f")))
	return hex.EncodeToString(h[:16])
}

func DocumentPageIDFor(ownerType, ownerID, pageSetID string, pageIndex int32) string {
	return "dp_" + shortSpatialSHA(ownerType, ownerID, pageSetID, strconv.Itoa(int(pageIndex)))
}

func SpatialRegionIDFor(targetType, targetID, subKey string) string {
	return "sr_" + shortSpatialSHA(targetType, targetID, subKey)
}

type RenderedPageMeta struct {
	PageIndex       int32
	SourceFileIndex int32
	SourcePageNo    int32
	WidthPx         int32
	HeightPx        int32
	RotationDeg     int16
	PDFMatrix       []byte
	FullImageKey    string
	PreviewImageKey string
	Base64Full      string
	Base64Preview   string
}

func UpsertSubmissionDocumentPagesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	submissionID, pageSetID string,
	pages []RenderedPageMeta,
	at time.Time,
) (map[int]string, error) {
	existing, err := q.ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: submissionID, PageSetID: pageSetID,
	})
	if err != nil {
		return nil, err
	}
	kept := make(map[int32]bool, len(pages))
	idByPage := make(map[int]string, len(pages))
	for _, p := range pages {
		kept[p.PageIndex] = true
		dpID := DocumentPageIDFor("submission", submissionID, pageSetID, p.PageIndex)
		row, err := q.UpsertDocumentPage(ctx, sqlcgen.UpsertDocumentPageParams{
			ID: dpID, OwnerType: "submission", OwnerID: submissionID, PageSetID: pageSetID,
			PageIndex: p.PageIndex, SourceFileIndex: p.SourceFileIndex, SourcePageNo: max(int32(1), p.SourcePageNo),
			PrintedPageLabel: "", WidthPx: max(int32(1), p.WidthPx), HeightPx: max(int32(1), p.HeightPx),
			RotationDeg: p.RotationDeg, PdfMatrix: p.PDFMatrix,
			FullImageKey: p.FullImageKey, PreviewImageKey: p.PreviewImageKey, CreatedAt: at,
		})
		if err != nil {
			return nil, err
		}
		idByPage[int(row.PageIndex)] = row.ID
	}
	var staleIDs []string
	for _, ex := range existing {
		if !kept[ex.PageIndex] {
			staleIDs = append(staleIDs, ex.ID)
		}
	}
	sort.Strings(staleIDs)
	for _, sid := range staleIDs {
		if err := q.DeleteDocumentPageByID(ctx, sid); err != nil {
			return nil, err
		}
	}
	return idByPage, nil
}

func ReplaceAnswerSpatialRegionsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	resultID string,
	docPageIDByPage map[int]string,
	regions []AnswerRegion,
	sliceKey *string,
	at time.Time,
) error {
	if len(docPageIDByPage) == 0 {
		return nil
	}
	existing, err := q.ListSpatialRegionsByTargetID(ctx, resultID)
	if err != nil {
		return err
	}
	nextIDs := make(map[string]bool)
	for idx, rg := range regions {
		dpID, ok := docPageIDByPage[rg.Page]
		if !ok {
			continue
		}
		targetType := "answer_work"
		if rg.Kind == "annotated_figure" {
			targetType = "annotated_figure"
		}
		subKey := strconv.Itoa(idx)
		srID := SpatialRegionIDFor(targetType, resultID, subKey)
		origin := "ai"
		if rg.Source == "teacher_manual" {
			origin = "teacher_manual"
		}
		verStatus := "unverified"
		if strings.TrimSpace(rg.Warning) != "" {
			verStatus = "overlap_warning"
		}
		rawPage := int32(rg.Page)
		id, err := q.UpsertSpatialRegion(ctx, sqlcgen.UpsertSpatialRegionParams{
			ID: srID, DocumentPageID: dpID, TargetType: targetType, TargetID: resultID,
			SubKey: subKey, BboxNorm: mustMarshalNoEscape(rg.BBox), RawReportedPage: &rawPage,
			CropImageKey: sliceKey, CropMode: "answer_slice", Origin: origin,
			VerificationStatus: verStatus, VerificationNote: TruncateRunes(rg.Warning, 1000),
			CreatedAt: at, UpdatedAt: at,
		})
		if err != nil {
			return err
		}
		nextIDs[id] = true
	}
	var stale []string
	for _, ex := range existing {
		if !nextIDs[ex.ID] {
			stale = append(stale, ex.ID)
		}
	}
	sort.Strings(stale)
	for _, sid := range stale {
		if err := q.DeleteSpatialRegionByID(ctx, sid); err != nil {
			return err
		}
	}
	return nil
}
