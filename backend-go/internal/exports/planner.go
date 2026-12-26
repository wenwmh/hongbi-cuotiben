package exports

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// ErrBundleBudgetExceeded indicates cumulative export bytes exceed MaxBundleBytes.
var ErrBundleBudgetExceeded = errors.New("导出配图总大小超出限制，请分卷导出")

// PlannedAsset represents one deduplicated figure file to stream into figures/.
type PlannedAsset struct {
	ZipPath        string
	Kind           string // raster | raster_to_png | svg | svg_to_png
	StorageKey     string
	MIME           string
	CleanSVG       string
	PreRenderedPNG []byte
	EstBytes       int64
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
	Assets               []*PlannedAsset
	ByQuestion           map[string]*ResolvedQuestionMedia
	TotalEstBytes        int64
	TotalInlineHTMLBytes int64
	UniqueImageCount     int
	UniqueSVGCount       int
	FigureInstanceCount  int
	MaxBytes             int64

	usedPaths  map[string]struct{}
	byDedupKey map[string]*PlannedAsset
	statCache  map[string]*assetMeta
	headBuf    []byte
}

func (p *AssetPlan) maxBytes() int64 {
	if p != nil && p.MaxBytes > 0 {
		return p.MaxBytes
	}
	return MaxBundleBytes
}

type assetMeta struct {
	ok            bool
	info          AssetInfo
	jpegTranscode bool
	err           error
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

// PlanDocumentAssets resolves all stem, option, and composite-part figures in doc
// into planned ZIP assets or inline TikZ/SVG without reading full raster bodies.
func (p *AssetPlan) PlanDocumentAssets(
	ctx context.Context,
	store AssetStore,
	transcoder Transcoder,
	doc *ExportDocument,
	forLaTeX bool,
) error {
	for idx, q := range doc.Questions {
		if err := ctx.Err(); err != nil {
			return err
		}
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
		if missing := q.vectorProblem(); missing != "" {
			return fmt.Errorf("%w: %s %s", ErrAssetMissing, qLabel, missing)
		}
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
			partKind := q.FigureKind
			if IsMathVectorKind(part.FigureKind) {
				partKind = part.FigureKind
			}
			pLabel := fmt.Sprintf("%s_p%d", qLabel, pIdx+1)
			pAsset, pTikZ, pSVG, perr := p.resolveSingleFigure(
				ctx, store, transcoder, pLabel, figMode, IsMathVectorKind(partKind),
				ptrStr(part.FigureImageKey), SanitizeTikZBlock(ptrStr(part.FigureTikZ)),
				SanitizeSVG(ptrStr(part.FigureSVG)), forLaTeX,
			)
			if perr != nil {
				return perr
			}
			pOpts, oerr := p.resolveOptionGroup(
				ctx, store, transcoder, pLabel, part.OptionLayout, part.StructuredOptions,
				figMode, partKind, forLaTeX,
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

func isFatalFigureErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrAssetMissing) || errors.Is(err, ErrAssetTranscodeFailed) {
		return false
	}
	return true
}

func (p *AssetPlan) resolveSingleFigure(
	ctx context.Context, store AssetStore, transcoder Transcoder,
	label, figMode string, isMathVec bool,
	imageKey, cleanTikZ, cleanSVG string, forLaTeX bool,
) (*PlannedAsset, string, string, error) {
	if isMathVec {
		if forLaTeX && cleanTikZ != "" {
			return nil, cleanTikZ, "", nil
		}
		if cleanSVG == "" && (imageKey != "" || cleanTikZ != "") {
			return nil, "", "", ErrAssetMissing
		}
		a, err := p.registerSVG(ctx, transcoder, cleanSVG, label, forLaTeX)
		if err == nil && cleanSVG != "" && a == nil {
			err = ErrAssetTranscodeFailed
		}
		if forLaTeX {
			return a, "", "", err
		}
		return a, "", cleanSVG, err
	}
	if forLaTeX {
		if figMode == "svg" {
			if cleanTikZ != "" {
				return nil, cleanTikZ, "", nil
			}
			a, svgErr := p.registerSVG(ctx, transcoder, cleanSVG, label, true)
			if a != nil {
				return a, "", "", nil
			}
			if isFatalFigureErr(svgErr) {
				return nil, "", "", svgErr
			}
			if figMode != "svg" || svgErr == nil {
				ra, rErr := p.registerRaster(ctx, store, transcoder, imageKey, label, true)
				if ra != nil {
					return ra, "", "", nil
				}
				if rErr != nil {
					return nil, "", "", rErr
				}
			}
			return nil, "", "", svgErr
		}
		a, rErr := p.registerRaster(ctx, store, transcoder, imageKey, label, true)
		if a != nil {
			return a, "", "", nil
		}
		if isFatalFigureErr(rErr) {
			return nil, "", "", rErr
		}
		if rErr != nil && figMode == "image" {
			return nil, "", "", rErr
		}
		if cleanTikZ != "" {
			return nil, cleanTikZ, "", nil
		}
		sa, svgErr := p.registerSVG(ctx, transcoder, cleanSVG, label, true)
		if sa != nil {
			return sa, "", "", nil
		}
		if svgErr != nil {
			return nil, "", "", svgErr
		}
		return nil, "", "", rErr
	}
	if figMode == "svg" {
		a, svgErr := p.registerSVG(ctx, transcoder, cleanSVG, label, false)
		if a != nil {
			return a, "", cleanSVG, nil
		}
		if svgErr != nil {
			return nil, "", "", svgErr
		}
		ra, rErr := p.registerRaster(ctx, store, transcoder, imageKey, label, false)
		return ra, "", "", rErr
	}
	a, rErr := p.registerRaster(ctx, store, transcoder, imageKey, label, false)
	if a != nil {
		return a, "", "", nil
	}
	if isFatalFigureErr(rErr) {
		return nil, "", "", rErr
	}
	if rErr != nil && figMode == "image" {
		return nil, "", "", rErr
	}
	sa, svgErr := p.registerSVG(ctx, transcoder, cleanSVG, label, false)
	if sa != nil {
		return sa, "", cleanSVG, nil
	}
	if svgErr != nil {
		return nil, "", "", svgErr
	}
	return nil, "", "", rErr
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
			SanitizeTikZBlock(ptrStr(o.FigureTikZ)) != "" {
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
			ctx, store, transcoder, optLabel, optMode, IsMathVectorKind(figKind),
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
