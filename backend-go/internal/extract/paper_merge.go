package extract

import (
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func normalizeFigureKind(raw string, hasFig bool) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "none", "geometry", "function_plot", "chart", "circuit", "illustration":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		if hasFig {
			return "illustration"
		}
		return "none"
	}
}

func normalizeOptionLayout(raw string) string {
	switch strings.TrimSpace(raw) {
	case "auto", "inline-4", "grid-2", "list", "in_stem_figure":
		return strings.TrimSpace(raw)
	default:
		return "auto"
	}
}

func normalizeFigureMode(raw, figKind string) string {
	switch strings.TrimSpace(raw) {
	case "auto", "image", "svg":
		return strings.TrimSpace(raw)
	default:
		if figKind == "illustration" {
			return "image"
		}
		return "auto"
	}
}

func normalizeAnswerSource(raw, ans string, parts []figures.QuestionPart, hasRefs bool) string {
	switch strings.TrimSpace(raw) {
	case "official", "ai_generated", "teacher", "none":
		return strings.TrimSpace(raw)
	}
	hasAns := strings.TrimSpace(ans) != ""
	for _, p := range parts {
		if strings.TrimSpace(p.AnswerLatex) != "" {
			hasAns = true
			break
		}
	}
	if !hasAns {
		return "none"
	}
	if hasRefs {
		return "official"
	}
	return "ai_generated"
}

// MergeExtractedQuestions merges two overlapping-window observations of the same question number.
func MergeExtractedQuestions(existing, incoming ExtractedQuestionRow) ExtractedQuestionRow {
	out := existing
	if len(incoming.StemLatex) > len(existing.StemLatex) {
		out.StemLatex = incoming.StemLatex
		out.NormalizedText = incoming.NormalizedText
	}
	if len(incoming.OptionsJson) > len(existing.OptionsJson) {
		out.OptionsJson = incoming.OptionsJson
		out.StructuredOptions = incoming.StructuredOptions
	}
	if len(incoming.Parts) > len(existing.Parts) {
		out.Parts = incoming.Parts
	}
	if out.AnswerLatex == "" && incoming.AnswerLatex != "" {
		out.AnswerLatex = incoming.AnswerLatex
		out.AnswerSource = incoming.AnswerSource
	}
	if out.AnalysisLatex == "" && incoming.AnalysisLatex != "" {
		out.AnalysisLatex = incoming.AnalysisLatex
	}
	if len(out.OptionFigures) == 0 && len(incoming.OptionFigures) > 0 {
		out.OptionFigures = incoming.OptionFigures
	}
	if len(out.PartFigures) == 0 && len(incoming.PartFigures) > 0 {
		out.PartFigures = incoming.PartFigures
	}
	// Select better, page-coherent figure across overlapping windows.
	if existing.StemPage != nil && incoming.StemPage != nil && *incoming.StemPage < *existing.StemPage {
		p := *incoming.StemPage
		out.StemPage = &p
	} else if existing.StemPage == nil {
		out.StemPage = incoming.StemPage
	}
	if existing.FigureBBox == nil && incoming.FigureBBox != nil {
		out.FigureBBox = incoming.FigureBBox
		out.FigurePage = incoming.FigurePage
		out.RawReportedFigurePage = incoming.RawReportedFigurePage
		out.FigureKind = incoming.FigureKind
	} else if existing.FigureBBox != nil && incoming.FigureBBox != nil {
		exCoherent := existing.FigurePage != nil && (out.StemPage == nil || *existing.FigurePage >= *out.StemPage)
		inCoherent := incoming.FigurePage != nil && (out.StemPage == nil || *incoming.FigurePage >= *out.StemPage)
		exDeg := IsDegenerateFigureBBox(*existing.FigureBBox)
		inDeg := IsDegenerateFigureBBox(*incoming.FigureBBox)
		if (inCoherent && !exCoherent) || (exCoherent == inCoherent && exDeg && !inDeg) {
			out.FigureBBox = incoming.FigureBBox
			out.FigurePage = incoming.FigurePage
			out.RawReportedFigurePage = incoming.RawReportedFigurePage
			out.FigureKind = incoming.FigureKind
		}
	}
	return out
}
