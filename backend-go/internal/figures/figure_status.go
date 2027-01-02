package figures

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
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
	ReviewedSvgHash   *string
	HasAnswerConflict bool
	MathWitnessStatus string
	HasDiagramSpec    bool
	StructuredOptions []StructuredOption
	Parts             []QuestionPart
	OnlyDraftPapers   bool
}

// IsPlaceholderStem reports whether a question stem is empty or a fallback placeholder.
func IsPlaceholderStem(stem string) bool {
	return domainpolicy.IsPlaceholderStem(stem, "")
}

// IsPlaceholderPartStem reports whether a composite part stem is empty or placeholder text.
func IsPlaceholderPartStem(stem, partNo string) bool {
	return domainpolicy.IsPlaceholderStem(stem, partNo)
}

// FindUnresolvedAnalysisWarning returns the first unresolved AI warning marker found in top-level or part analysis.
func FindUnresolvedAnalysisWarning(analysis string, parts []QuestionPart) string {
	var partsJSON []byte
	if len(parts) > 0 {
		partsJSON, _ = json.Marshal(parts)
	}
	return domainpolicy.FindUnresolvedAnalysisWarning(analysis, partsJSON)
}

// ComputeQuestionReadiness computes server-driven readiness capabilities and
// incorporates PendingVectorReview into CanVerify and CanAssemble.
func ComputeQuestionReadiness(in domainpolicy.QuestionReadinessInput) *domainpolicy.QuestionReadiness {
	r := domainpolicy.ComputeQuestionReadiness(in)
	if domainpolicy.PendingVectorReview(in.FigureKind, in.FigureSvg, in.ReviewedSvgHash) {
		r.CanVerify = false
		r.CanAssemble = false
		r.Blockers = append(r.Blockers, domainpolicy.ReadinessBlocker{
			Code:    domainpolicy.BlockerFigureUnready,
			Message: "矢量配图尚未人工审校确认，请先审校矢量图后再审定入库",
		})
	}
	return &r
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
// once stem and figures are complete, keeps AI-generated SVG diagrams in 'candidate' until
// reviewed_svg_hash matches md5(figure_svg), and only promotes to 'verified' when answer_source
// is official/teacher, trust invariants are clean, and the question is not draft-only.
func ResolvePoolStatusAfterFigureUpdate(in FigureStatusInput) string {
	if domainpolicy.IsPlaceholderStem(in.StemLatex, "") {
		return "incomplete"
	}
	for _, p := range in.Parts {
		if domainpolicy.IsPlaceholderStem(p.StemLatex, p.PartNo) {
			return "incomplete"
		}
	}
	if hasFigureReadinessProblem(in) {
		return "incomplete"
	}
	next := in.CurrentPoolStatus
	if next == "incomplete" {
		next = "candidate"
	}
	if domainpolicy.PendingVectorReview(in.FigureKind, derefTrim(in.FigureSvg), in.ReviewedSvgHash) {
		return "candidate"
	}
	mw := strings.ToLower(strings.TrimSpace(in.MathWitnessStatus))
	if in.HasAnswerConflict || mw == "unverified" || mw == "falsified" || FindUnresolvedAnalysisWarning(in.AnalysisLatex, in.Parts) != "" {
		return "candidate"
	}
	if next == "verified" {
		return "verified"
	}
	if next == "candidate" &&
		(in.AnswerSource == "official" || in.AnswerSource == "teacher") &&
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
