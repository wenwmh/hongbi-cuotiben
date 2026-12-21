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
	if k == "" || store == nil {
		return &assetMeta{}
	}
	if cached, ok := p.statCache[k]; ok {
		return cached
	}
	info, err := store.StatAndSniff(ctx, k, MaxFigureBytes)
	if err != nil {
		m := &assetMeta{ok: false}
		p.statCache[k] = m
		return m
	}

	rc, _, openErr := store.OpenStream(ctx, k, MaxFigureBytes)
	if openErr != nil {
		m := &assetMeta{ok: false}
		p.statCache[k] = m
		return m
	}
	head := make([]byte, maxRasterHeaderRead)
	n, _ := io.ReadFull(rc, head)
	headSlice := head[:n]

	// Validate raster dimensions via DecodeConfig BEFORE any decoding to defeat pixel bombs.
	cfgReader := io.MultiReader(
		bytes.NewReader(headSlice),
		io.LimitReader(rc, maxRasterConfigRead-int64(n)),
	)
	_, _, cfgErr := CheckRasterConfig(cfgReader)
	_ = rc.Close()
	if cfgErr != nil {
		m := &assetMeta{ok: false}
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
		return nil, nil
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
	if p.TotalEstBytes+meta.info.Size >= MaxBundleBytes {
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
		if err != nil || len(pngBytes) == 0 {
			// Gracefully allow caller to fall back to raster image before HTTP 200.
			return nil, nil
		}
		kind, ext, mime, est = "svg_to_png", "png", "image/png", int64(len(pngBytes))
		preRendered = pngBytes
	}
	if p.TotalEstBytes+est >= MaxBundleBytes {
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
