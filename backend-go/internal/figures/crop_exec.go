package figures

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	_ "image/png"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	docxMIME           = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	maxPageImageBytes  = 25 * 1024 * 1024
	maxFigureCropBytes = 20 * 1024 * 1024
)

type pageImageResult struct {
	Key    string
	Bytes  []byte
	Width  int
	Height int
}

// loadOrRenderPaperPage loads a cached paper page (full/preview) or renders it on-demand
// via py-tools zero-copy /v2/pdf/render-to-dir (falling back to TCP /pdf/render-page).
func (s *Service) loadOrRenderPaperPage(
	ctx context.Context,
	paper sqlcgen.GetPaperByIDRow,
	targetPage int,
	resolution string,
) (*pageImageResult, error) {
	if resolution != "preview" {
		resolution = "full"
	}
	fallbackRes := "preview"
	if resolution == "preview" {
		fallbackRes = "full"
	}

	primaryKey := pageKey("paper", paper.ID, targetPage, resolution)
	if data, err := s.store.Get(ctx, primaryKey, maxPageImageBytes); err == nil && len(data) > 0 {
		w, h := readImageDimensions(data)
		return &pageImageResult{Key: primaryKey, Bytes: data, Width: w, Height: h}, nil
	}
	fallbackKey := pageKey("paper", paper.ID, targetPage, fallbackRes)
	if data, err := s.store.Get(ctx, fallbackKey, maxPageImageBytes); err == nil && len(data) > 0 {
		w, h := readImageDimensions(data)
		return &pageImageResult{Key: fallbackKey, Bytes: data, Width: w, Height: h}, nil
	}

	if s.py == nil {
		return nil, httpx.ErrNotFound("原卷页图不存在，无法重裁配图")
	}

	var sourceFiles []SourceFile
	_ = json.Unmarshal(paper.SourceFiles, &sourceFiles)

	cursor := 0
	for _, sf := range sourceFiles {
		if sf.Mime == docxMIME || strings.TrimSpace(sf.Key) == "" {
			continue
		}
		filePages := 1
		if sf.Mime == "application/pdf" {
			n, err := s.getPDFPageCount(ctx, sf)
			if err != nil || n <= 0 {
				continue
			}
			filePages = n
		}
		if targetPage <= cursor+filePages {
			localPage := targetPage - cursor
			fullBuf, prevBuf, err := s.renderSingleSourcePage(ctx, sf, localPage)
			if err != nil {
				return nil, httpx.ErrNotFound("原卷页图不存在，无法重裁配图")
			}
			fullKey := pageKey("paper", paper.ID, targetPage, "full")
			prevKey := pageKey("paper", paper.ID, targetPage, "preview")
			if len(fullBuf) > 0 {
				_ = s.store.Put(ctx, fullKey, fullBuf)
			}
			if len(prevBuf) > 0 {
				_ = s.store.Put(ctx, prevKey, prevBuf)
			}
			if resolution == "preview" && len(prevBuf) > 0 {
				w, h := readImageDimensions(prevBuf)
				return &pageImageResult{Key: prevKey, Bytes: prevBuf, Width: w, Height: h}, nil
			}
			if len(fullBuf) > 0 {
				w, h := readImageDimensions(fullBuf)
				return &pageImageResult{Key: fullKey, Bytes: fullBuf, Width: w, Height: h}, nil
			}
			if len(prevBuf) > 0 {
				w, h := readImageDimensions(prevBuf)
				return &pageImageResult{Key: prevKey, Bytes: prevBuf, Width: w, Height: h}, nil
			}
			return nil, httpx.ErrNotFound("原卷页图不存在，无法重裁配图")
		}
		cursor += filePages
	}
	return nil, httpx.ErrNotFound("原卷页图不存在，无法重裁配图")
}

func (s *Service) getPDFPageCount(ctx context.Context, sf SourceFile) (int, error) {
	if s.dataDir != "" {
		if resp, err := s.py.PDFInfoFile(ctx, pytools.PDFInfoFileRequest{
			SourceKey: sf.Key,
			Mime:      sf.Mime,
		}); err == nil && resp.PageCount > 0 {
			return resp.PageCount, nil
		}
	}
	raw, err := s.store.Get(ctx, sf.Key, assets.MaxPDFSingleFileBytes)
	if err != nil {
		return 0, err
	}
	return s.py.PDFPageCountMultipart(ctx, raw, sf.Mime)
}

func (s *Service) renderSingleSourcePage(ctx context.Context, sf SourceFile, localPage int) ([]byte, []byte, error) {
	if s.dataDir != "" && s.workDir != "" {
		outRelDir := fmt.Sprintf("render/%s", uuid.NewString())
		resp, err := s.py.PDFRenderToDir(ctx, pytools.PDFRenderToDirRequest{
			SourceKey: sf.Key,
			OutputDir: outRelDir,
			Mime:      sf.Mime,
			StartPage: &localPage,
			EndPage:   &localPage,
		})
		if err == nil && len(resp.Pages) > 0 {
			defer func() { _ = os.RemoveAll(filepath.Join(s.workDir, filepath.FromSlash(outRelDir))) }()
			p := resp.Pages[0]
			var fullBuf, prevBuf []byte
			if p.FullRelPath != "" {
				fullBuf, _ = os.ReadFile(filepath.Join(s.workDir, filepath.FromSlash(p.FullRelPath)))
			}
			if p.PreviewRelPath != "" {
				prevBuf, _ = os.ReadFile(filepath.Join(s.workDir, filepath.FromSlash(p.PreviewRelPath)))
			}
			if len(fullBuf) > 0 || len(prevBuf) > 0 {
				return fullBuf, prevBuf, nil
			}
		}
	}

	// Fallback: TCP single-page render
	raw, err := s.store.Get(ctx, sf.Key, assets.MaxPDFSingleFileBytes)
	if err != nil {
		return nil, nil, err
	}
	pageImg, err := s.py.PDFRenderSinglePageMultipart(ctx, raw, sf.Mime, localPage)
	if err != nil {
		return nil, nil, err
	}
	fullBuf, _ := base64.StdEncoding.DecodeString(pageImg.Full)
	prevBuf, _ := base64.StdEncoding.DecodeString(pageImg.Preview)
	return fullBuf, prevBuf, nil
}

// cropFigureZeroCopy executes 1-second zero-copy /v2/image/crop-slice when shared volumes are available,
// gracefully falling back to local Go JPEG crop + optional TCP clean-illustration.
func (s *Service) cropFigureZeroCopy(
	ctx context.Context,
	page *pageImageResult,
	bbox [4]float64,
	cropMode string,
	cleanBackground bool,
) ([]byte, error) {
	// Map DB crop_mode ("default" | "option" | "raw_manual") to py-tools /v2 mode ("stem" | "option" | "raw")
	v2Mode := "stem"
	switch cropMode {
	case "option":
		v2Mode = "option"
	case "raw_manual":
		if !cleanBackground {
			v2Mode = "raw"
		}
	}

	if s.py != nil && s.dataDir != "" && s.workDir != "" && page.Key != "" {
		outRel := fmt.Sprintf("crops/%s.jpg", uuid.NewString())
		pad := 0.0
		maxEdge := 1280
		quality := 90
		cleanBg := cleanBackground
		stripEdges := false // teacher manual recrop preserves captions/labels
		resp, err := s.py.ImageCropSlice(ctx, pytools.CropSliceRequest{
			Operation:       "figure_crop",
			SourceKey:       page.Key,
			SourceRoot:      "data",
			OutputRelKey:    outRel,
			BBox:            &bbox,
			Mode:            v2Mode,
			PaddingRatio:    &pad,
			CleanBackground: &cleanBg,
			StripStrayEdges: &stripEdges,
			MaxEdge:         &maxEdge,
			OutputFormat:    "jpeg",
			Quality:         &quality,
		})
		if err == nil && resp.OutputRelPath != "" {
			fullPath := filepath.Join(s.workDir, filepath.FromSlash(resp.OutputRelPath))
			defer func() { _ = os.Remove(fullPath) }()
			if data, rErr := os.ReadFile(fullPath); rErr == nil && len(data) > 0 {
				return data, nil
			}
		}
	}

	// Fallback: local Go raster crop (+ optional TCP clean-illustration)
	cropped, err := cropImageLocal(page.Bytes, bbox)
	if err != nil {
		return nil, httpx.ErrBadRequest("框选区域过小或图片损坏，请适当放大选区后重试")
	}
	if cleanBackground && s.py != nil {
		cleanMode := "default"
		if cropMode == "option" {
			cleanMode = "option"
		}
		if cleaned, cErr := s.py.CleanIllustrationCrop(ctx, cropped, cleanMode, false); cErr == nil && cleaned.Data != "" {
			if decoded, dErr := base64.StdEncoding.DecodeString(cleaned.Data); dErr == nil && len(decoded) > 0 {
				cropped = decoded
			}
		}
	}
	return cropped, nil
}

func cropImageLocal(pageBytes []byte, bbox [4]float64) ([]byte, error) {
	src, _, err := image.Decode(bytes.NewReader(pageBytes))
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 16 || h < 16 {
		return nil, errors.New("source image too small")
	}
	left := max(0, min(w-1, int(math.Floor(bbox[0]*float64(w)/1000.0))))
	top := max(0, min(h-1, int(math.Floor(bbox[1]*float64(h)/1000.0))))
	right := max(left+1, min(w, int(math.Ceil(bbox[2]*float64(w)/1000.0))))
	bottom := max(top+1, min(h, int(math.Ceil(bbox[3]*float64(h)/1000.0))))
	if right-left < 16 || bottom-top < 16 {
		return nil, errors.New("crop area too small")
	}

	dst := image.NewRGBA(image.Rect(0, 0, right-left, bottom-top))
	draw.Draw(dst, dst.Bounds(), src, image.Pt(b.Min.X+left, b.Min.Y+top), draw.Src)

	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 90}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func readImageDimensions(data []byte) (int, int) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return 1600, 2263
	}
	return cfg.Width, cfg.Height
}

// cleanupRetiredKeys deletes retired storage keys ONLY when no remaining DB row references them.
// Mirrors packages/worker/src/questionFigureCleanup.ts using JSONB jsonb_path_ops GIN containment probes.
func (s *Service) cleanupRetiredKeys(ctx context.Context, keys []string) {
	seen := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}

		directProbe, _ := json.Marshal([]map[string]string{{"figureImageKey": k}})
		nestedProbe, _ := json.Marshal([]map[string]any{
			{"structuredOptions": []map[string]string{{"figureImageKey": k}}},
		})

		refPtr, err := s.q.IsFigureKeyStillReferenced(ctx, sqlcgen.IsFigureKeyStillReferencedParams{
			FigureImageKey: &k,
			Column2:        directProbe,
			Column3:        nestedProbe,
		})
		if err != nil || (refPtr != nil && *refPtr) {
			continue
		}
		if err := s.store.Delete(ctx, k); err != nil && !errors.Is(err, storage.ErrNotFound) && s.logger != nil {
			s.logger.Warn("failed to delete retired figure key", "key", k, "err", err)
		}
	}
}
