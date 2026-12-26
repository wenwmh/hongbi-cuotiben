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
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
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
		return nil, assets.ErrNotFound("原卷页图不存在，无法重裁配图")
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
				return nil, assets.ErrNotFound("原卷页图不存在，无法重裁配图")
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
			return nil, assets.ErrNotFound("原卷页图不存在，无法重裁配图")
		}
		cursor += filePages
	}
	return nil, assets.ErrNotFound("原卷页图不存在，无法重裁配图")
}

func (s *Service) getPDFPageCount(ctx context.Context, sf SourceFile) (int, error) {
	if s.dataDir != "" {
		resp, err := s.py.PDFInfoFile(ctx, pytools.PDFInfoFileRequest{
			SourceKey: sf.Key,
			Mime:      sf.Mime,
		})
		if err == nil && resp.PageCount > 0 {
			return resp.PageCount, nil
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("py-tools /v2/pdf/info-file failed, falling back to multipart /pdf/info", "key", sf.Key, "err", err)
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
		// Register cleanup BEFORE invoking py-tools so cancelled/timed-out calls never leak dirs.
		defer assets.RemoveWorkPath(s.workDir, outRelDir, true, s.logger)
		resp, err := s.py.PDFRenderToDir(ctx, pytools.PDFRenderToDirRequest{
			SourceKey: sf.Key,
			OutputDir: outRelDir,
			Mime:      sf.Mime,
			StartPage: &localPage,
			EndPage:   &localPage,
		})
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("py-tools /v2/pdf/render-to-dir failed, falling back to multipart /pdf/render", "key", sf.Key, "page", localPage, "err", err)
			}
		} else if len(resp.Pages) > 0 {
			p := resp.Pages[0]
			var fullBuf, prevBuf []byte
			if p.FullRelPath != "" {
				if buf, rErr := assets.ReadWorkFileLimited(s.workDir, outRelDir, p.FullRelPath, false, maxPageImageBytes); rErr == nil {
					fullBuf = buf
				} else if s.logger != nil {
					s.logger.Warn("failed to read /v2 rendered full page", "path", p.FullRelPath, "err", rErr)
				}
			}
			if p.PreviewRelPath != "" {
				if buf, rErr := assets.ReadWorkFileLimited(s.workDir, outRelDir, p.PreviewRelPath, false, maxPageImageBytes); rErr == nil {
					prevBuf = buf
				} else if s.logger != nil {
					s.logger.Warn("failed to read /v2 rendered preview page", "path", p.PreviewRelPath, "err", rErr)
				}
			}
			if len(fullBuf) > 0 || len(prevBuf) > 0 {
				return fullBuf, prevBuf, nil
			}
		}
	}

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

// cropFigureZeroCopy executes zero-copy /v2/image/crop-slice when shared volumes are available,
// gracefully falling back to pixel-bomb-guarded local Go JPEG crop + optional TCP clean-illustration.
func (s *Service) cropFigureZeroCopy(
	ctx context.Context,
	page *pageImageResult,
	bbox [4]float64,
	cropMode, figureKind string,
	cleanBackground bool,
) ([]byte, error) {
	if figurepolicy.VectorOnly(figureKind) {
		return nil, assets.ErrConflict("数理配图仅允许矢量重绘，原卷裁片仅供核对")
	}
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
		// Register cleanup BEFORE invoking py-tools so cancelled/timed-out calls never leak files.
		defer assets.RemoveWorkPath(s.workDir, outRel, false, s.logger)
		pad := 0.0
		maxEdge := 1280
		quality := 90
		cleanBg := cleanBackground
		stripEdges := false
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
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("py-tools /v2/image/crop-slice failed, falling back to local crop", "key", page.Key, "err", err)
			}
		} else if resp.OutputRelPath != "" {
			data, rErr := assets.ReadWorkFileLimited(s.workDir, outRel, resp.OutputRelPath, true, maxFigureCropBytes)
			if rErr == nil && len(data) > 0 {
				return data, nil
			}
			if rErr != nil && s.logger != nil {
				s.logger.Warn("failed to read /v2 crop output from workDir, falling back to local crop", "path", resp.OutputRelPath, "err", rErr)
			}
		}
	}

	cropped, err := cropImageLocal(page.Bytes, bbox)
	if err != nil {
		if errors.Is(err, assets.ErrImageTooLarge) {
			return nil, assets.ErrUnprocessableEntity("图片分辨率超出安全上限，请缩放后重试")
		}
		return nil, assets.ErrBadRequest("框选区域过小或图片损坏，请适当放大选区后重试")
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
	src, err := assets.DecodeImageBounded(pageBytes, assets.MaxDecodeImageDim, assets.MaxDecodeImagePixels)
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

// cleanupRetiredKeys deletes retired storage keys ONLY when no remaining DB row references them,
// using an independent 10s background context so client disconnect after commit never leaks blobs.
func (s *Service) cleanupRetiredKeys(keys []string) {
	cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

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

		refPtr, err := s.q.IsFigureKeyStillReferenced(cleanCtx, sqlcgen.IsFigureKeyStillReferencedParams{
			FigureImageKey: &k,
			Column2:        directProbe,
			Column3:        nestedProbe,
		})
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("failed to check retired figure key references", "key", k, "err", err)
			}
			continue
		}
		if refPtr != nil && *refPtr {
			continue
		}
		if err := s.store.Delete(cleanCtx, k); err != nil && !errors.Is(err, storage.ErrNotFound) && s.logger != nil {
			s.logger.Warn("failed to delete retired figure key", "key", k, "err", err)
		}
	}
}
