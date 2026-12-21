package exports

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
)

// ErrBundleBudgetExceeded indicates cumulative export bytes exceed MaxBundleBytes.
var ErrBundleBudgetExceeded = errors.New("导出配图总大小超出限制，请分卷导出")

// PlannedAsset represents one deduplicated figure file to stream into figures/.
type PlannedAsset struct {
	ZipPath    string
	Kind       string // raster | raster_to_png | svg | svg_to_png
	StorageKey string
	MIME       string
	CleanSVG   string
	EstBytes   int64
}

// ResolvedOptionMedia holds resolved figure info for a single choice option.
type ResolvedOptionMedia struct {
	Key          string
	ContentLatex string
	FigurePath   string
	FigureTikZ   string
	FigureSVG    string
	Asset        *PlannedAsset
}

// ResolvedPartMedia holds resolved figure info for a composite sub-question.
type ResolvedPartMedia struct {
	FigurePath string
	FigureTikZ string
	FigureSVG  string
	Asset      *PlannedAsset
	Options    []ResolvedOptionMedia
}

// ResolvedQuestionMedia holds all resolved figure links for one ExportQuestion.
type ResolvedQuestionMedia struct {
	FigurePath string
	FigureTikZ string
	FigureSVG  string
	Asset      *PlannedAsset
	Options    []ResolvedOptionMedia
	PartsByKey map[string]*ResolvedPartMedia
}

// AssetPlan holds Phase A metadata for all figures in one or more ExportDocuments.
type AssetPlan struct {
	Assets              []*PlannedAsset
	ByQuestion          map[string]*ResolvedQuestionMedia
	TotalEstBytes       int64
	UniqueImageCount    int
	UniqueSVGCount      int
	FigureInstanceCount int

	usedPaths  map[string]struct{}
	byDedupKey map[string]*PlannedAsset
	statCache  map[string]*assetMeta
}

type assetMeta struct {
	ok            bool
	info          AssetInfo
	jpegTranscode bool
}

// NewAssetPlan constructs an empty AssetPlan ready for planning one or more documents.
func NewAssetPlan() *AssetPlan {
	return &AssetPlan{
		ByQuestion: make(map[string]*ResolvedQuestionMedia),
		usedPaths:  make(map[string]struct{}),
		byDedupKey: make(map[string]*PlannedAsset),
		statCache:  make(map[string]*assetMeta),
	}
}

func (p *AssetPlan) allocatePath(base, ext string) (string, error) {
	first := fmt.Sprintf("figures/%s.%s", base, ext)
	if err := ValidateZipFigurePath(first); err != nil {
		return "", err
	}
	if _, exists := p.usedPaths[first]; !exists {
		p.usedPaths[first] = struct{}{}
		return first, nil
	}
	for seq := 2; seq < 100_000; seq++ {
		cand := fmt.Sprintf("figures/%s_%d.%s", base, seq, ext)
		if err := ValidateZipFigurePath(cand); err != nil {
			return "", err
		}
		if _, exists := p.usedPaths[cand]; !exists {
			p.usedPaths[cand] = struct{}{}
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
	needsTranscode := false
	if checkJPEG && info.MIME == "image/jpeg" {
		if rc, _, openErr := store.OpenStream(ctx, k, MaxFigureBytes); openErr == nil {
			head := make([]byte, maxRasterHeaderRead)
			n, _ := io.ReadFull(rc, head)
			_ = rc.Close()
			needsTranscode = JPEGNeedsTranscode(head[:n])
		}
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
	dedupKey := "md_img:" + k
	if forLaTeX {
		dedupKey = "tex_img:" + k
	}
	if existing, ok := p.byDedupKey[dedupKey]; ok {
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
	p.UniqueImageCount++
	p.FigureInstanceCount++
	return asset, nil
}

func (p *AssetPlan) registerSVG(transcoder Transcoder, rawSVG, label string, forLaTeX bool) (*PlannedAsset, error) {
	clean := SanitizeSVG(rawSVG)
	if clean == "" {
		return nil, nil
	}
	h := shortHash(clean)
	dedupKey := fmt.Sprintf("md_svg:%s:%d", h, len(clean))
	if forLaTeX {
		dedupKey = fmt.Sprintf("tex_svg:%s:%d", h, len(clean))
	}
	if existing, ok := p.byDedupKey[dedupKey]; ok {
		p.FigureInstanceCount++
		return existing, nil
	}
	kind, ext, mime, est := "svg", "svg", "image/svg+xml", int64(len(clean))
	if forLaTeX {
		if transcoder == nil {
			return nil, nil
		}
		kind, ext, mime, est = "svg_to_png", "png", "image/png", 64*1024
	}
	if p.TotalEstBytes+est >= MaxBundleBytes {
		return nil, ErrBundleBudgetExceeded
	}
	zipPath, err := p.allocatePath(SanitizeASCIIFigureSegment(label, "fig")+"_"+h, ext)
	if err != nil {
		return nil, err
	}
	asset := &PlannedAsset{
		ZipPath: zipPath, Kind: kind, MIME: mime, CleanSVG: clean, EstBytes: est,
	}
	p.Assets = append(p.Assets, asset)
	p.byDedupKey[dedupKey] = asset
	p.TotalEstBytes += est
	p.UniqueSVGCount++
	p.FigureInstanceCount++
	return asset, nil
}

// PlanDocumentAssets resolves all stem, option, and composite-part figures in doc
// into planned ZIP assets or inline TikZ/SVG without reading full image bodies.
func (p *AssetPlan) PlanDocumentAssets(
	ctx context.Context,
	store AssetStore,
	transcoder Transcoder,
	doc *ExportDocument,
	forLaTeX bool,
) error {
	for idx, q := range doc.Questions {
		qKey := q.Key
		if qKey == "" {
			qKey = fmt.Sprintf("index:%d", idx)
		}
		noSeg := NormalizeQuestionNo(q.No)
		if noSeg == "" {
			noSeg = fmt.Sprintf("%d", idx+1)
		}
		qLabel := "q" + SanitizeASCIIFigureSegment(noSeg, fmt.Sprintf("%d", idx+1))
		figMode := q.FigureMode
		if figMode == "" {
			figMode = "auto"
		}
		isMathVec := IsMathVectorKind(q.FigureKind)
		res := &ResolvedQuestionMedia{}
		var err error
		res.Asset, res.FigureTikZ, res.FigureSVG, err = p.resolveSingleFigure(
			ctx, store, transcoder, qLabel, figMode, isMathVec,
			q.FigureImageKey, SanitizeTikZBlock(q.FigureTikZ), SanitizeSVG(q.FigureSVG), forLaTeX,
		)
		if err != nil {
			return err
		}
		if res.Asset != nil {
			res.FigurePath = res.Asset.ZipPath
		}
		res.Options, err = p.resolveOptionGroup(
			ctx, store, transcoder, qLabel, q.OptionLayout, q.StructuredOptions,
			figMode, q.FigureKind, forLaTeX,
		)
		if err != nil {
			return err
		}
		for pIdx, part := range q.Parts {
			pLabel := fmt.Sprintf("%s_p%d", qLabel, pIdx+1)
			pAsset, pTikZ, pSVG, perr := p.resolveSingleFigure(
				ctx, store, transcoder, pLabel, figMode, isMathVec,
				ptrStr(part.FigureImageKey), SanitizeTikZBlock(ptrStr(part.FigureTikZ)),
				SanitizeSVG(ptrStr(part.FigureSVG)), forLaTeX,
			)
			if perr != nil {
				return perr
			}
			pOpts, oerr := p.resolveOptionGroup(
				ctx, store, transcoder, pLabel, part.OptionLayout, part.StructuredOptions,
				figMode, q.FigureKind, forLaTeX,
			)
			if oerr != nil {
				return oerr
			}
			if pAsset != nil || pTikZ != "" || pSVG != "" || len(pOpts) > 0 {
				if res.PartsByKey == nil {
					res.PartsByKey = make(map[string]*ResolvedPartMedia)
				}
				pm := &ResolvedPartMedia{FigureTikZ: pTikZ, FigureSVG: pSVG, Asset: pAsset, Options: pOpts}
				if pAsset != nil {
					pm.FigurePath = pAsset.ZipPath
				}
				key := part.ID
				if key == "" {
					key = fmt.Sprintf("part:%d", pIdx)
				}
				res.PartsByKey[key] = pm
			}
		}
		p.ByQuestion[qKey] = res
	}
	return nil
}

func (p *AssetPlan) resolveSingleFigure(
	ctx context.Context, store AssetStore, transcoder Transcoder,
	label, figMode string, isMathVec bool,
	imageKey, cleanTikZ, cleanSVG string, forLaTeX bool,
) (*PlannedAsset, string, string, error) {
	if forLaTeX {
		preferVec := figMode == "svg" || (figMode == "auto" && isMathVec && (cleanTikZ != "" || cleanSVG != ""))
		if preferVec {
			if cleanTikZ != "" {
				return nil, cleanTikZ, "", nil
			}
			if a, err := p.registerSVG(transcoder, cleanSVG, label, true); err != nil || a != nil {
				return a, "", "", err
			}
			a, err := p.registerRaster(ctx, store, transcoder, imageKey, label, true)
			return a, "", "", err
		}
		if a, err := p.registerRaster(ctx, store, transcoder, imageKey, label, true); err != nil || a != nil {
			return a, "", "", err
		}
		if cleanTikZ != "" {
			return nil, cleanTikZ, "", nil
		}
		a, err := p.registerSVG(transcoder, cleanSVG, label, true)
		return a, "", "", err
	}
	if figMode == "svg" || (figMode == "auto" && isMathVec && cleanSVG != "") {
		if a, err := p.registerSVG(transcoder, cleanSVG, label, false); err != nil || a != nil {
			return a, "", cleanSVG, err
		}
		a, err := p.registerRaster(ctx, store, transcoder, imageKey, label, false)
		return a, "", "", err
	}
	if a, err := p.registerRaster(ctx, store, transcoder, imageKey, label, false); err != nil || a != nil {
		return a, "", "", err
	}
	a, err := p.registerSVG(transcoder, cleanSVG, label, false)
	return a, "", cleanSVG, err
}

func (p *AssetPlan) resolveOptionGroup(
	ctx context.Context, store AssetStore, transcoder Transcoder,
	qLabel, layout string, rawOpts []StructuredOption,
	figMode, figKind string, forLaTeX bool,
) ([]ResolvedOptionMedia, error) {
	if layout == "in_stem_figure" || len(rawOpts) == 0 {
		return nil, nil
	}
	ordered := OrderStructuredOptions(rawOpts)
	anyFig := false
	for _, o := range ordered {
		if strings.TrimSpace(ptrStr(o.FigureImageKey)) != "" ||
			SanitizeSVG(ptrStr(o.FigureSVG)) != "" ||
			strings.TrimSpace(ptrStr(o.FigureTikZ)) != "" {
			anyFig = true
			break
		}
	}
	if !anyFig {
		return nil, nil
	}
	optMode := "svg"
	if shouldPreferOriginalForOptions(ordered, figMode, figKind) {
		optMode = "image"
	}
	out := make([]ResolvedOptionMedia, 0, len(ordered))
	for _, opt := range ordered {
		optKey := strings.ToUpper(strings.TrimSpace(opt.Key))
		optLabel := qLabel + "_opt" + SanitizeASCIIFigureSegment(optKey, "X")
		asset, tikz, svg, err := p.resolveSingleFigure(
			ctx, store, transcoder, optLabel, optMode, true,
			strings.TrimSpace(ptrStr(opt.FigureImageKey)),
			SanitizeTikZBlock(ptrStr(opt.FigureTikZ)),
			SanitizeSVG(ptrStr(opt.FigureSVG)), forLaTeX,
		)
		if err != nil {
			return nil, err
		}
		figPath := ""
		if asset != nil {
			figPath = asset.ZipPath
		}
		out = append(out, ResolvedOptionMedia{
			Key: optKey, ContentLatex: strings.TrimSpace(opt.ContentLatex),
			FigurePath: figPath, FigureTikZ: tikz, FigureSVG: svg, Asset: asset,
		})
	}
	return out, nil
}
