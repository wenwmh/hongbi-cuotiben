package exports

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

// PaperExportPreflightIssue matches apps/web/src/lib/paperExportApi.ts PaperExportPreflightIssue.
type PaperExportPreflightIssue struct {
	PaperQuestionID string  `json:"paperQuestionId"`
	QuestionID      *string `json:"questionId"`
	No              string  `json:"no"`
	OrderIndex      int32   `json:"orderIndex"`
	Reason          string  `json:"reason"`
	Target          string  `json:"target"` // stem | option | part | part_option
	OptionKey       string  `json:"optionKey,omitempty"`
	PartID          string  `json:"partId,omitempty"`
	PartNo          string  `json:"partNo,omitempty"`
	WarningCode     string  `json:"warningCode,omitempty"`
}

// PaperExportPreflightResult matches apps/web/src/lib/paperExportApi.ts PaperExportPreflightResponse.
type PaperExportPreflightResult struct {
	PaperID              string                      `json:"paperId"`
	Title                string                      `json:"title"`
	QuestionCount        int                         `json:"questionCount"`
	HasRasterFigures     bool                        `json:"hasRasterFigures"`
	HasAnyFigures        bool                        `json:"hasAnyFigures"`
	RasterFigureCount    int                         `json:"rasterFigureCount"`
	VectorFigureCount    int                         `json:"vectorFigureCount"`
	RecommendedTexFormat string                      `json:"recommendedTexFormat"`
	RecommendedMdFormat  string                      `json:"recommendedMdFormat"`
	MissingCount         int                         `json:"missingCount"`
	Issues               []PaperExportPreflightIssue `json:"issues"`
}

var (
	reStrongStemCue   = figurepolicy.StrongStemCue
	reChoiceGraphCue  = regexp.MustCompile(`(?:四个图形|下列图形|以下图形|四个图案|下列图案|四个图标|下列图标|以下图标|图标)`)
	reBareOptLabel    = regexp.MustCompile(`^[A-Ha-h][.、．:：\s)]*$`)
	spatialWarnStates = map[string]bool{
		"page_mismatch_warning": true,
		"overlap_warning":       true,
		"clipped_warning":       true,
		"rejected":              true,
	}
)

func formatSpatialWarningReason(status, note string) string {
	detail := strings.TrimSpace(note)
	switch status {
	case "page_mismatch_warning":
		if detail != "" {
			return fmt.Sprintf("原图疑似错页（%s）", detail)
		}
		return "原图疑似错页，请核对原卷页码并重框"
	case "overlap_warning":
		if detail != "" {
			return fmt.Sprintf("原图裁框疑似重叠（%s）", detail)
		}
		return "原图裁框疑似与同页他题重叠，请核对并重框"
	case "clipped_warning":
		if detail != "" {
			return fmt.Sprintf("原图边缘疑似裁切不全（%s）", detail)
		}
		return "原图边缘疑似裁切不全，请核对并重框"
	default:
		if detail != "" {
			return fmt.Sprintf("原图空间校验未通过（%s）", detail)
		}
		return "原图空间校验未通过，请重新框选"
	}
}

func shouldPreferOriginalForOptions(opts []StructuredOption, figureMode, figureKind string) bool {
	if IsMathVectorKind(figureKind) {
		return false
	}
	if figureMode == "image" {
		return true
	}
	if figureMode == "auto" && figureKind == "illustration" {
		return true
	}
	figBearing := 0
	allValidVec := true
	for _, o := range opts {
		hasKey := strings.TrimSpace(ptrStr(o.FigureImageKey)) != ""
		hasVec := SanitizeSVG(ptrStr(o.FigureSVG)) != "" || SanitizeTikZBlock(ptrStr(o.FigureTikZ)) != ""
		if hasKey || hasVec {
			figBearing++
			if !hasVec {
				allValidVec = false
			}
		}
	}
	if figBearing == 0 {
		return false
	}
	if !allValidVec {
		return true
	}
	for _, o := range opts {
		if strings.TrimSpace(o.ContentLatex) == "" &&
			SanitizeSVG(ptrStr(o.FigureSVG)) == "" &&
			SanitizeTikZBlock(ptrStr(o.FigureTikZ)) == "" {
			return true
		}
	}
	return false
}

type preflightCtx struct {
	ctx             context.Context
	store           AssetStore
	vectorOnly      bool
	rasterCache     map[string]bool
	regionsByTarget map[string][]sqlcgen.SpatialRegion
	issues          []PaperExportPreflightIssue
	rasterCount     int
	vectorCount     int
	hasNonTikZVec   bool
	tikZOnly        bool
}

type optPresence struct {
	opt       StructuredOption
	hasRaster bool
	hasSVG    bool
	hasTikZ   bool
}

func (p *preflightCtx) hasRaster(key string) bool {
	if p.vectorOnly {
		return false
	}
	k := strings.TrimSpace(key)
	if k == "" {
		return false
	}
	if v, ok := p.rasterCache[k]; ok {
		return v
	}
	_, err := p.store.StatAndSniff(p.ctx, k, MaxFigureBytes)
	ok := err == nil
	p.rasterCache[k] = ok
	return ok
}

func (p *preflightCtx) countVector(svg, tikz bool) {
	if svg || tikz {
		p.vectorCount++
		p.hasNonTikZVec = p.hasNonTikZVec || !tikz
		p.tikZOnly = p.tikZOnly || !svg
	}
}

func (p *preflightCtx) scanOptions(opts []StructuredOption) (stats []optPresence, anyFig, allFig, anyKey, allEmptyText, hasText bool) {
	allFig = len(opts) >= 2
	allEmptyText = len(opts) >= 2
	stats = make([]optPresence, 0, len(opts))
	for _, o := range opts {
		or := p.hasRaster(ptrStr(o.FigureImageKey))
		osvg := SanitizeSVG(ptrStr(o.FigureSVG)) != ""
		otikz := SanitizeTikZBlock(ptrStr(o.FigureTikZ)) != ""
		if or {
			p.rasterCount++
		} else {
			p.countVector(osvg, otikz)
		}
		if or || osvg || otikz {
			anyFig = true
		} else {
			allFig = false
		}
		if strings.TrimSpace(ptrStr(o.FigureImageKey)) != "" {
			anyKey = true
		}
		if strings.TrimSpace(o.ContentLatex) != "" {
			allEmptyText = false
			hasText = true
		}
		stats = append(stats, optPresence{opt: o, hasRaster: or, hasSVG: osvg, hasTikZ: otikz})
	}
	return stats, anyFig, allFig, anyKey, allEmptyText, hasText
}

func (p *preflightCtx) findWarn(q ExportQuestion, targetType string, subKeys []string, imgKey string) *sqlcgen.SpatialRegion {
	if strings.TrimSpace(imgKey) == "" {
		return nil
	}
	keySet := make(map[string]struct{}, len(subKeys))
	for _, sk := range subKeys {
		keySet[sk] = struct{}{}
	}
	var cands []sqlcgen.SpatialRegion
	cands = append(cands, p.regionsByTarget[q.ID]...)
	if q.QuestionID != "" && q.QuestionID != q.ID {
		cands = append(cands, p.regionsByTarget[q.QuestionID]...)
	}
	var matched []sqlcgen.SpatialRegion
	for _, r := range cands {
		if r.TargetType != targetType || !spatialWarnStates[r.VerificationStatus] {
			continue
		}
		if _, ok := keySet[r.SubKey]; !ok {
			continue
		}
		if r.CropImageKey != nil && *r.CropImageKey != "" && *r.CropImageKey != imgKey {
			continue
		}
		matched = append(matched, r)
	}
	if len(matched) == 0 {
		return nil
	}
	sort.SliceStable(matched, func(i, j int) bool {
		ai := matched[i].TargetID == q.ID
		aj := matched[j].TargetID == q.ID
		if ai != aj {
			return ai
		}
		return matched[i].UpdatedAt.After(matched[j].UpdatedAt)
	})
	return &matched[0]
}

// InspectPaperPreflight checks missing figures, TikZ quality, and spatial warnings
// using O(1) StatAndSniff without buffering full image bodies in memory.
func InspectPaperPreflight(
	ctx context.Context,
	store AssetStore,
	paperID, title string,
	questions []ExportQuestion,
	regions []sqlcgen.SpatialRegion,
) PaperExportPreflightResult {
	p := &preflightCtx{
		ctx:             ctx,
		store:           store,
		rasterCache:     make(map[string]bool),
		regionsByTarget: make(map[string][]sqlcgen.SpatialRegion),
		issues:          make([]PaperExportPreflightIssue, 0),
	}
	for _, reg := range regions {
		p.regionsByTarget[reg.TargetID] = append(p.regionsByTarget[reg.TargetID], reg)
	}
	for _, q := range questions {
		p.vectorOnly = IsMathVectorKind(q.FigureKind)
		p.tikZOnly = false
		before := len(p.issues)
		p.inspectQuestion(q)
		if len(p.issues) == before {
			reason := q.vectorProblem()
			if reason == "" && p.tikZOnly {
				reason = "仅有 TikZ 配图，HTML / Markdown 导出缺少 SVG"
			}
			if reason != "" {
				p.issues = append(p.issues, PaperExportPreflightIssue{
					PaperQuestionID: q.ID, No: q.No, OrderIndex: q.OrderIndex, Target: "stem", Reason: reason,
				})
			}
		}
	}
	recTex := "tex"
	if p.rasterCount > 0 || p.hasNonTikZVec {
		recTex = "tex_zip"
	}
	recMd := "md"
	if p.rasterCount > 0 || p.vectorCount > 0 {
		recMd = "md_zip"
	}
	return PaperExportPreflightResult{
		PaperID:              paperID,
		Title:                title,
		QuestionCount:        len(questions),
		HasRasterFigures:     p.rasterCount > 0,
		HasAnyFigures:        p.rasterCount > 0 || p.vectorCount > 0,
		RasterFigureCount:    p.rasterCount,
		VectorFigureCount:    p.vectorCount,
		RecommendedTexFormat: recTex,
		RecommendedMdFormat:  recMd,
		MissingCount:         len(p.issues),
		Issues:               p.issues,
	}
}

func (p *preflightCtx) inspectQuestion(q ExportQuestion) {
	var qidPtr *string
	if q.QuestionID != "" {
		v := q.QuestionID
		qidPtr = &v
	}
	hasMainRaster := p.hasRaster(q.FigureImageKey)
	hasMainSVG := SanitizeSVG(q.FigureSVG) != ""
	hasMainTikZ := SanitizeTikZBlock(q.FigureTikZ) != ""
	hasMainVec := hasMainSVG || hasMainTikZ
	hasAnyMain := hasMainRaster || hasMainVec
	if hasMainRaster {
		p.rasterCount++
	} else {
		p.countVector(hasMainSVG, hasMainTikZ)
	}

	orderedOpts := OrderStructuredOptions(q.StructuredOptions)
	var optStats []optPresence
	var anyOptFig, allOptFig, anyOptKey, allOptEmpty, hasTextOpts bool
	if q.OptionLayout != "in_stem_figure" {
		optStats, anyOptFig, allOptFig, anyOptKey, allOptEmpty, hasTextOpts = p.scanOptions(orderedOpts)
	}
	if !hasTextOpts {
		for _, line := range q.OptionsJSON {
			if strings.TrimSpace(reBareOptLabel.ReplaceAllString(strings.TrimSpace(line), "")) != "" {
				hasTextOpts = true
				break
			}
		}
	}
	isGraphicChoice := q.Kind == "choice" && q.OptionLayout != "in_stem_figure" &&
		(anyOptFig || anyOptKey || allOptEmpty)
	if isGraphicChoice {
		for _, st := range optStats {
			if !st.hasRaster && !st.hasSVG && !st.hasTikZ {
				keyBroken := strings.TrimSpace(ptrStr(st.opt.FigureImageKey)) != ""
				if keyBroken || strings.TrimSpace(st.opt.ContentLatex) == "" || anyOptFig {
					ok := strings.ToUpper(strings.TrimSpace(st.opt.Key))
					reason := fmt.Sprintf("缺少选项 %s 配图", ok)
					if keyBroken {
						reason = fmt.Sprintf("选项 %s 原图文件缺失", ok)
					}
					p.issues = append(p.issues, PaperExportPreflightIssue{
						PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
						Reason: reason, Target: "option", OptionKey: ok,
					})
				}
			}
		}
	}

	if q.OptionLayout == "in_stem_figure" {
		if !hasAnyMain {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: "缺少题干原图（四个图形选项内嵌于题干配图）", Target: "stem",
			})
		}
	} else if strings.TrimSpace(q.FigureImageKey) != "" && !hasMainRaster && !hasMainVec {
		p.issues = append(p.issues, PaperExportPreflightIssue{
			PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
			Reason: "题干原图文件缺失且无可用矢量图", Target: "stem",
		})
	} else {
		expectsStem := reStrongStemCue.MatchString(q.StemLatex) || q.HasDiagramSpec ||
			(q.FigureKind != "" && q.FigureKind != "none" && !isGraphicChoice) ||
			(q.Kind == "choice" && reChoiceGraphCue.MatchString(q.StemLatex) &&
				!hasTextOpts && !allOptFig && !anyOptFig && !isGraphicChoice)
		if expectsStem && !hasAnyMain {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: "缺少题干原图", Target: "stem",
			})
		}
	}

	usesTikZ := hasMainTikZ && !(q.FigureMode == "image" && hasMainRaster) &&
		(q.FigureMode == "svg" || IsMathVectorKind(q.FigureKind) || !hasMainRaster)
	usesMainVec := !(q.FigureMode == "image" && hasMainRaster) &&
		(usesTikZ || (hasMainSVG && (q.FigureMode == "svg" || IsMathVectorKind(q.FigureKind) || !hasMainRaster)))
	if hasMainRaster && !usesMainVec {
		if w := p.findWarn(q, "question_stem_figure", []string{""}, q.FigureImageKey); w != nil {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: formatSpatialWarningReason(w.VerificationStatus, w.VerificationNote),
				Target: "stem", WarningCode: w.VerificationStatus,
			})
		}
	}
	if usesTikZ {
		if reason := InspectTikZQualityIssue(q.FigureTikZ); reason != "" {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: reason, Target: "stem", WarningCode: "tikz_quality_warning",
			})
		}
	}
	preferOrigOpts := shouldPreferOriginalForOptions(orderedOpts, q.FigureMode, q.FigureKind)
	for _, st := range optStats {
		if !st.hasRaster || (!preferOrigOpts && (st.hasSVG || st.hasTikZ)) {
			continue
		}
		nk := strings.ToUpper(strings.TrimSpace(st.opt.Key))
		if w := p.findWarn(q, "option_figure", []string{nk}, ptrStr(st.opt.FigureImageKey)); w != nil {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: fmt.Sprintf("选项 %s %s", nk, formatSpatialWarningReason(w.VerificationStatus, w.VerificationNote)),
				Target: "option", OptionKey: nk, WarningCode: w.VerificationStatus,
			})
		}
	}
	for _, part := range q.Parts {
		p.inspectPart(q, qidPtr, part, hasAnyMain)
	}
}
