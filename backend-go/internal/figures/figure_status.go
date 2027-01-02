package figures

import (
	"bytes"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

var (
	reBarePlaceholderStem     = regexp.MustCompile(`^第\s*[^\s]{1,32}\s*题$`)
	unresolvedAnalysisMarkers = []string{
		"冲突待核",
		"未经数值沙箱验证",
	}
	placeholderStemMarkers = []string{
		"自由直批占位",
		"纯答题卡占位",
		"可在试卷校对台补全原题干",
		"待补充原题干",
	}
)

// FigureStatusInput carries post-mutation question state for resolving pool_status after redraw/recrop.
type FigureStatusInput struct {
	CurrentPoolStatus string
	StemLatex         string
	OptionLayout      string
	AnalysisLatex     string
	AnswerSource      string
	FigureKind        string
	FigureImageKey    *string
	FigureSvg         *string
	FigureTikz        *string
	HasDiagramSpec    bool
	StructuredOptions []StructuredOption
	Parts             []QuestionPart
	OnlyDraftPapers   bool
}

// IsPlaceholderStem reports whether a question stem is empty or a fallback placeholder.
func IsPlaceholderStem(stem string) bool {
	s := strings.TrimSpace(stem)
	if s == "" || s == "（Word 试卷内容）" || s == "(Word 试卷内容)" {
		return true
	}
	if reBarePlaceholderStem.MatchString(s) {
		return true
	}
	for _, marker := range placeholderStemMarkers {
		if strings.Contains(s, marker) {
			return true
		}
	}
	return false
}

// IsPlaceholderPartStem reports whether a composite part stem is empty or placeholder text.
func IsPlaceholderPartStem(stem, partNo string) bool {
	s := strings.TrimSpace(stem)
	if s == "" {
		return true
	}
	if n := strings.TrimSpace(partNo); n != "" && s == n {
		return true
	}
	return IsPlaceholderStem(s)
}

// FindUnresolvedAnalysisWarning returns the first unresolved AI warning marker found in top-level or part analysis.
func FindUnresolvedAnalysisWarning(analysis string, parts []QuestionPart) string {
	for _, marker := range unresolvedAnalysisMarkers {
		if strings.Contains(analysis, marker) {
			return marker
		}
		for _, p := range parts {
			if strings.Contains(p.AnalysisLatex, marker) {
				return marker
			}
		}
	}
	return ""
}

func toExportStructuredOptions(opts []StructuredOption, vectorOnly bool) []exports.StructuredOption {
	out := make([]exports.StructuredOption, len(opts))
	for i, o := range opts {
		key := o.FigureImageKey
		if vectorOnly && o.FigureSvg != nil && exports.SanitizeSVG(*o.FigureSvg) != "" {
			key = nil
		}
		out[i] = exports.StructuredOption{
			Key:            o.Key,
			ContentLatex:   o.ContentLatex,
			FigureSVG:      o.FigureSvg,
			FigureImageKey: key,
		}
	}
	return out
}

func hasFigureReadinessProblem(in FigureStatusInput) bool {
	stemVec := exports.IsMathVectorKind(in.FigureKind)
	effStemKey := derefTrim(in.FigureImageKey)
	if stemVec && in.FigureSvg != nil && exports.SanitizeSVG(*in.FigureSvg) != "" {
		effStemKey = ""
	}
	expOpts := toExportStructuredOptions(in.StructuredOptions, stemVec)
	expParts := make([]exports.QuestionPart, len(in.Parts))
	for i, p := range in.Parts {
		partVec := stemVec || exports.IsMathVectorKind(p.FigureKind)
		pKey := p.FigureImageKey
		if partVec && p.FigureSvg != nil && exports.SanitizeSVG(*p.FigureSvg) != "" {
			pKey = nil
		}
		expParts[i] = exports.QuestionPart{
			ID:                p.ID,
			PartNo:            p.PartNo,
			Kind:              p.Kind,
			MaxScore:          p.MaxScore,
			StemLatex:         p.StemLatex,
			OptionLayout:      p.OptionLayout,
			FigureKind:        p.FigureKind,
			FigureSVG:         p.FigureSvg,
			FigureImageKey:    pKey,
			StructuredOptions: toExportStructuredOptions(p.StructuredOptions, partVec),
		}
	}
	media := exports.ExportQuestion{
		FigureKind:        in.FigureKind,
		StemLatex:         in.StemLatex,
		OptionLayout:      in.OptionLayout,
		FigureImageKey:    effStemKey,
		FigureSVG:         derefTrim(in.FigureSvg),
		FigureTikZ:        derefTrim(in.FigureTikz),
		HasDiagramSpec:    in.HasDiagramSpec,
		StructuredOptions: expOpts,
		Parts:             expParts,
	}
	if media.AssemblyVectorProblem() != "" {
		return true
	}
	hasUnreviewed := func(k string) bool {
		return strings.TrimSpace(k) != "" && history.UnreviewedBitmap(k)
	}
	if hasUnreviewed(effStemKey) {
		return true
	}
	for _, o := range expOpts {
		if hasUnreviewed(derefTrim(o.FigureImageKey)) {
			return true
		}
	}
	for _, p := range expParts {
		if hasUnreviewed(derefTrim(p.FigureImageKey)) {
			return true
		}
		for _, o := range p.StructuredOptions {
			if hasUnreviewed(derefTrim(o.FigureImageKey)) {
				return true
			}
		}
	}
	return false
}

// ResolvePoolStatusAfterFigureUpdate lifts pool_status out of 'incomplete' to 'candidate'
// once stem and figures are complete, and auto-promotes to 'verified' when answer_source is
// official/teacher, analysis has no unresolved warning, and the question is not draft-only.
func ResolvePoolStatusAfterFigureUpdate(in FigureStatusInput) string {
	if in.CurrentPoolStatus == "verified" {
		return "verified"
	}
	if IsPlaceholderStem(in.StemLatex) {
		return in.CurrentPoolStatus
	}
	for _, p := range in.Parts {
		if IsPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return in.CurrentPoolStatus
		}
	}
	if hasFigureReadinessProblem(in) {
		return in.CurrentPoolStatus
	}
	next := in.CurrentPoolStatus
	if next == "incomplete" {
		next = "candidate"
	}
	if next == "candidate" &&
		(in.AnswerSource == "official" || in.AnswerSource == "teacher") &&
		FindUnresolvedAnalysisWarning(in.AnalysisLatex, in.Parts) == "" &&
		!in.OnlyDraftPapers {
		return "verified"
	}
	return next
}

func isOnlyDraftLockedPapers(lockedPapers map[string]sqlcgen.LockPaperByIDRow) bool {
	if len(lockedPapers) == 0 {
		return false
	}
	for _, p := range lockedPapers {
		if p.SourceKind != "draft" {
			return false
		}
	}
	return true
}

func hasNonNullJSONBytes(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	return len(t) > 0 && !bytes.Equal(t, []byte("null"))
}
