package exports

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func base64EncodedSize(rawBytes int64) int64 {
	if rawBytes <= 0 {
		return 0
	}
	return ((rawBytes + 2) / 3) * 4
}

func (p *AssetPlan) allocatePath(base, ext string) (string, error) {
	first := fmt.Sprintf("figures/%s.%s", base, ext)
	if err := ValidateZipFigurePath(first); err != nil {
		return "", err
	}
	lowerFirst := strings.ToLower(first)
	if _, exists := p.usedPaths[lowerFirst]; !exists {
		p.usedPaths[lowerFirst] = struct{}{}
		return first, nil
	}
	for seq := 2; seq < 100_000; seq++ {
		cand := fmt.Sprintf("figures/%s_%d.%s", base, seq, ext)
		if err := ValidateZipFigurePath(cand); err != nil {
			return "", err
		}
		lowerCand := strings.ToLower(cand)
		if _, exists := p.usedPaths[lowerCand]; !exists {
			p.usedPaths[lowerCand] = struct{}{}
			return cand, nil
		}
	}
	return "", errors.New("exhausted figure filename space")
}

func (p *AssetPlan) inspectRaster(ctx context.Context, store AssetStore, key string, checkJPEG bool) *assetMeta {
	k := strings.TrimSpace(key)
	if k == "" {
		return &assetMeta{}
	}
	if err := ctx.Err(); err != nil {
		return &assetMeta{err: err}
	}
	if store == nil {
		return &assetMeta{err: fmt.Errorf("%w (%s): asset store unavailable", ErrAssetReadFailed, k)}
	}
	if cached, ok := p.statCache[k]; ok {
		return cached
	}
	info, err := store.StatAndSniff(ctx, k, MaxFigureBytes)
	if err != nil {
		m := &assetMeta{ok: false, err: wrapAssetReadErr(k, err)}
		p.statCache[k] = m
		return m
	}

	rc, _, openErr := store.OpenStream(ctx, k, MaxFigureBytes)
	if openErr != nil {
		m := &assetMeta{ok: false, err: wrapAssetReadErr(k, openErr)}
		p.statCache[k] = m
		return m
	}
	if len(p.headBuf) < maxRasterHeaderRead {
		p.headBuf = make([]byte, maxRasterHeaderRead)
	}
	n, readErr := io.ReadFull(rc, p.headBuf)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		_ = rc.Close()
		m := &assetMeta{ok: false, err: wrapAssetReadErr(k, readErr)}
		p.statCache[k] = m
		return m
	}
	headSlice := p.headBuf[:n]

	// Validate raster dimensions via DecodeConfig BEFORE any decoding to defeat pixel bombs.
	cfgReader := io.MultiReader(
		bytes.NewReader(headSlice),
		io.LimitReader(rc, maxRasterConfigRead-int64(n)),
	)
	_, _, cfgErr := CheckRasterConfig(cfgReader)
	_ = rc.Close()
	if cfgErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return &assetMeta{ok: false, err: ctxErr}
		}
		if errors.Is(cfgErr, ErrRasterPixelBomb) {
			// Pixel bombs are intentionally skipped in Phase A (guarded by transcode_test.go).
			m := &assetMeta{ok: false}
			p.statCache[k] = m
			return m
		}
		m := &assetMeta{ok: false, err: wrapAssetReadErr(k, cfgErr)}
		p.statCache[k] = m
		return m
	}

	needsTranscode := false
	if checkJPEG && info.MIME == "image/jpeg" {
		needsTranscode = JPEGNeedsTranscode(headSlice)
	}
	m := &assetMeta{ok: true, info: info, jpegTranscode: needsTranscode}
	p.statCache[k] = m
	return m
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:4])
}

func (p *AssetPlan) registerRaster(
	ctx context.Context,
	store AssetStore,
	transcoder Transcoder,
	key, label string,
	forLaTeX bool,
) (*PlannedAsset, error) {
	k := strings.TrimSpace(key)
	if k == "" {
		return nil, nil
	}
	meta := p.inspectRaster(ctx, store, k, forLaTeX)
	if !meta.ok {
		return nil, meta.err
	}
	inlineAdd := base64EncodedSize(meta.info.Size)
	dedupKey := "md_img:" + k
	if forLaTeX {
		dedupKey = "tex_img:" + k
	}
	if existing, ok := p.byDedupKey[dedupKey]; ok {
		p.TotalInlineHTMLBytes += inlineAdd
		p.FigureInstanceCount++
		return existing, nil
	}
	kind, ext := "raster", meta.info.Ext
	if forLaTeX && (meta.info.MIME == "image/webp" || meta.jpegTranscode) {
		if transcoder == nil {
			if meta.info.MIME == "image/webp" {
				return nil, nil
			}
		} else {
			kind, ext = "raster_to_png", "png"
		}
	}
	if p.TotalEstBytes+meta.info.Size >= p.maxBytes() {
		return nil, ErrBundleBudgetExceeded
	}
	zipPath, err := p.allocatePath(SanitizeASCIIFigureSegment(label, "fig")+"_"+shortHash(k), ext)
	if err != nil {
		return nil, err
	}
	asset := &PlannedAsset{
		ZipPath: zipPath, Kind: kind, StorageKey: k, MIME: meta.info.MIME, EstBytes: meta.info.Size,
	}
	p.Assets = append(p.Assets, asset)
	p.byDedupKey[dedupKey] = asset
	p.TotalEstBytes += meta.info.Size
	p.TotalInlineHTMLBytes += inlineAdd
	p.UniqueImageCount++
	p.FigureInstanceCount++
	return asset, nil
}

func (p *AssetPlan) registerSVG(
	ctx context.Context,
	transcoder Transcoder,
	rawSVG, label string,
	forLaTeX bool,
) (*PlannedAsset, error) {
	clean := SanitizeSVG(rawSVG)
	if clean == "" {
		return nil, nil
	}
	inlineAdd := int64(len(clean))
	h := shortHash(clean)
	dedupKey := fmt.Sprintf("md_svg:%s:%d", h, len(clean))
	if forLaTeX {
		dedupKey = fmt.Sprintf("tex_svg:%s:%d", h, len(clean))
	}
	if existing, ok := p.byDedupKey[dedupKey]; ok {
		p.TotalInlineHTMLBytes += inlineAdd
		p.FigureInstanceCount++
		return existing, nil
	}

	kind, ext, mime, est := "svg", "svg", "image/svg+xml", int64(len(clean))
	var preRendered []byte
	if forLaTeX {
		if transcoder == nil || !transcoder.CanRasterizeSVG() {
			return nil, nil
		}
		pngBytes, err := transcoder.SVGToPNG(ctx, clean)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
				errors.Is(err, storage.ErrByteBudget) || errors.Is(err, ErrRasterPixelBomb) {
				return nil, err
			}
			return nil, fmt.Errorf("%w (%s): %v", ErrAssetTranscodeFailed, label, err)
		}
		if len(pngBytes) == 0 {
			return nil, fmt.Errorf("%w (%s): empty svg raster output", ErrAssetTranscodeFailed, label)
		}
		kind, ext, mime, est = "svg_to_png", "png", "image/png", int64(len(pngBytes))
		preRendered = pngBytes
	}
	if p.TotalEstBytes+est >= p.maxBytes() {
		return nil, ErrBundleBudgetExceeded
	}
	zipPath, err := p.allocatePath(SanitizeASCIIFigureSegment(label, "fig")+"_"+h, ext)
	if err != nil {
		return nil, err
	}
	asset := &PlannedAsset{
		ZipPath: zipPath, Kind: kind, MIME: mime, CleanSVG: clean, PreRenderedPNG: preRendered, EstBytes: est,
	}
	p.Assets = append(p.Assets, asset)
	p.byDedupKey[dedupKey] = asset
	p.TotalEstBytes += est
	p.TotalInlineHTMLBytes += inlineAdd
	p.UniqueSVGCount++
	p.FigureInstanceCount++
	return asset, nil
}
