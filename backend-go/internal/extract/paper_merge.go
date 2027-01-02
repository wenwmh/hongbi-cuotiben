package extract

import (
	"fmt"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func normalizeFigureKind(raw string, hasFig bool) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "statistical_chart":
		return "chart"
	case "number_line", "coordinate", "solid_geometry":
		return "geometry"
	case "geometry", "function_plot", "chart", "circuit", "illustration":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		if hasFig {
			return "geometry"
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

// normalizeAnswerSource strictly binds provenance to explicit per-question evidence (#101).
// NEVER promotes a missing/unknown answerSource to "official" merely because the paper has answer attachments,
// NEVER trusts LLM-claimed "official"/"teacher" when the paper has zero answer attachments (!hasRefs),
// and treats non-empty AI analysis (top-level or composite parts) as AI-generated even when answerLatex is empty.
func normalizeAnswerSource(raw, ans, analysis string, parts []figures.QuestionPart, hasRefs bool) string {
	hasContent := strings.TrimSpace(ans) != "" || strings.TrimSpace(analysis) != ""
	for _, p := range parts {
		if strings.TrimSpace(p.AnswerLatex) != "" || strings.TrimSpace(p.AnalysisLatex) != "" {
			hasContent = true
			break
		}
	}
	if !hasContent {
		return "none"
	}
	if !hasRefs {
		return "ai_generated"
	}
	switch strings.TrimSpace(raw) {
	case "official", "ai_generated", "teacher":
		return strings.TrimSpace(raw)
	case "none":
		return "ai_generated"
	default:
		return "ai_generated"
	}
}

type atomicAnswerBundle struct {
	Answer        string
	Analysis      string
	Source        string
	HasPartAnswer bool
	EvidencePages []int
	Conflict      bool
	ConflictNote  string
	Diagnostics   []MergeDiagnostic
}

func answerSourceRank(src string) int {
	switch strings.TrimSpace(src) {
	case "teacher":
		return 4
	case "official":
		return 3
	case "ai_generated":
		return 2
	default:
		return 1
	}
}

func unionSortedPages(a, b []int) []int {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	seen := make(map[int]bool, len(a)+len(b))
	out := make([]int, 0, len(a)+len(b))
	for _, p := range a {
		if p > 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, p := range b {
		if p > 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Ints(out)
	return out
}

func hasPartsAnswerContent(parts []figures.QuestionPart) bool {
	for _, p := range parts {
		if strings.TrimSpace(p.AnswerLatex) != "" || strings.TrimSpace(p.AnalysisLatex) != "" {
			return true
		}
	}
	return false
}

// mergeAtomicAnswerBundles merges two (answer, analysis, answerSource, evidencePages) candidates atomically (#101):
// - Higher provenance rank (teacher > official > ai_generated > none) wins as a complete unit.
// - Composite questions whose official answers live in Parts[].AnswerLatex are NOT treated as empty.
// - An AI candidate NEVER overwrites an official answer or splices its analysis into an official bundle.
// - Narrative proof / ruler-and-compass wording variations keep the fuller atomic bundle without false conflict.
// - Equal-rank conflicting short answers record structured MergeDiagnostics and flag Conflict=true for review.
func mergeAtomicAnswerBundles(existing, incoming atomicAnswerBundle, scope string) atomicAnswerBundle {
	if scope == "" {
		scope = "stem"
	}
	exEmpty := strings.TrimSpace(existing.Answer) == "" && strings.TrimSpace(existing.Analysis) == "" && !existing.HasPartAnswer
	inEmpty := strings.TrimSpace(incoming.Answer) == "" && strings.TrimSpace(incoming.Analysis) == "" && !incoming.HasPartAnswer
	if exEmpty && !inEmpty {
		return incoming
	}
	if inEmpty {
		return existing
	}

	exRank := answerSourceRank(existing.Source)
	inRank := answerSourceRank(incoming.Source)
	if inRank > exRank {
		return incoming
	}
	if exRank > inRank {
		return existing
	}

	// Same provenance rank: never splice answer from one candidate with analysis from a different answer!
	exAns := normalizeAnswerForCompare(existing.Answer)
	inAns := normalizeAnswerForCompare(incoming.Answer)
	mergedPages := unionSortedPages(existing.EvidencePages, incoming.EvidencePages)
	mergedDiags := appendUniqueDiagnostics(existing.Diagnostics, incoming.Diagnostics...)

	if exAns == "" && inAns != "" {
		res := incoming
		res.EvidencePages = mergedPages
		res.Diagnostics = mergedDiags
		return res
	}
	if inAns == "" && exAns != "" {
		res := existing
		res.EvidencePages = mergedPages
		res.Diagnostics = mergedDiags
		return res
	}
	if exAns == inAns || isNarrativeOrProofAnswer(existing.Answer) || isNarrativeOrProofAnswer(incoming.Answer) {
		// Equal normalized answer OR wording variation in construction/proof prose: pick the fuller atomic bundle.
		chosen := existing
		exWeight := len([]rune(strings.TrimSpace(existing.Answer))) + len([]rune(strings.TrimSpace(existing.Analysis)))
		inWeight := len([]rune(strings.TrimSpace(incoming.Answer))) + len([]rune(strings.TrimSpace(incoming.Analysis)))
		if exAns == inAns {
			if len([]rune(strings.TrimSpace(incoming.Analysis))) > len([]rune(strings.TrimSpace(existing.Analysis))) {
				chosen = incoming
			}
		} else if inWeight > exWeight {
			chosen = incoming
		}
		chosen.EvidencePages = mergedPages
		chosen.Conflict = existing.Conflict || incoming.Conflict
		chosen.Diagnostics = mergedDiags
		if chosen.ConflictNote == "" {
			chosen.ConflictNote = existing.ConflictNote
		}
		if chosen.ConflictNote == "" {
			chosen.ConflictNote = incoming.ConflictNote
		}
		return chosen
	}

	// Same provenance rank with genuinely conflicting short answers: keep existing atomic bundle, record structured diagnostic.
	out := existing
	out.EvidencePages = mergedPages
	out.Conflict = true
	kept := truncateErrMsg(strings.TrimSpace(existing.Answer), 120)
	cand := truncateErrMsg(strings.TrimSpace(incoming.Answer), 120)
	note := fmt.Sprintf("多窗口同级别(%s)答案冲突待核：保留「%s」，冲突候选「%s」（页码 %v）",
		firstNonEmptyStr(existing.Source, "ai_generated"),
		kept,
		cand,
		incoming.EvidencePages,
	)
	if out.ConflictNote == "" {
		out.ConflictNote = note
	} else if !strings.Contains(out.ConflictNote, note) {
		out.ConflictNote = out.ConflictNote + "；" + note
	}
	out.Diagnostics = appendUniqueDiagnostics(mergedDiags, MergeDiagnostic{
		Scope:     scope,
		Kind:      "answer_conflict",
		Kept:      kept,
		Candidate: cand,
		Pages:     append([]int(nil), incoming.EvidencePages...),
	})
	return out
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// mergeExtractedPartsAtomically merges composite sub-questions across windows while strictly
// enforcing AnswerSource provenance rank (official never overwritten by ai_generated) (#101 P1-7).
func mergeExtractedPartsAtomically(
	existingParts, incomingParts []figures.QuestionPart,
	exSource, inSource string,
	exPages, inPages []int,
) ([]figures.QuestionPart, bool, string, []MergeDiagnostic) {
	if len(incomingParts) == 0 {
		return existingParts, false, "", nil
	}
	if len(existingParts) == 0 {
		return incomingParts, false, "", nil
	}
	exRank := answerSourceRank(exSource)
	inRank := answerSourceRank(inSource)
	if inRank > exRank {
		// Higher provenance incoming window wins atomically for composite parts; keep any extra existing stems only if missing.
		merged := append([]figures.QuestionPart(nil), incomingParts...)
		seen := make(map[string]bool, len(merged))
		for _, p := range merged {
			seen[NormalizeQuestionNo(p.PartNo)] = true
		}
		for _, ep := range existingParts {
			if !seen[NormalizeQuestionNo(ep.PartNo)] {
				cp := ep
				// Strip lower-rank AI answer/analysis when attaching to higher-rank official question.
				if exRank < inRank {
					cp.AnswerLatex = ""
					cp.AnalysisLatex = ""
				}
				merged = append(merged, cp)
			}
		}
		return merged, false, "", nil
	}
	if exRank > inRank {
		// Existing has higher provenance (e.g. official): NEVER let lower-rank AI parts overwrite or contaminate official parts!
		return existingParts, false, "", nil
	}

	// Same provenance rank: align by normalized PartNo and merge each part's (answer, analysis) atomically.
	merged := append([]figures.QuestionPart(nil), existingParts...)
	idxByKey := make(map[string]int, len(merged))
	for i, p := range merged {
		idxByKey[NormalizeQuestionNo(p.PartNo)] = i
	}
	conflict := false
	var conflictNotes []string
	var diags []MergeDiagnostic
	for _, ip := range incomingParts {
		k := NormalizeQuestionNo(ip.PartNo)
		idx, ok := idxByKey[k]
		if !ok {
			idxByKey[k] = len(merged)
			merged = append(merged, ip)
			continue
		}
		ep := merged[idx]
		if len(ip.StemLatex) > len(ep.StemLatex) {
			ep.StemLatex = ip.StemLatex
		}
		pb := mergeAtomicAnswerBundles(
			atomicAnswerBundle{Answer: ep.AnswerLatex, Analysis: ep.AnalysisLatex, Source: exSource, EvidencePages: exPages},
			atomicAnswerBundle{Answer: ip.AnswerLatex, Analysis: ip.AnalysisLatex, Source: inSource, EvidencePages: inPages},
			partDiagScope(ep.PartNo),
		)
		ep.AnswerLatex = pb.Answer
		ep.AnalysisLatex = pb.Analysis
		if pb.Conflict {
			conflict = true
			if pb.ConflictNote != "" {
				conflictNotes = append(conflictNotes, fmt.Sprintf("小问%s: %s", ep.PartNo, pb.ConflictNote))
			}
		}
		diags = appendUniqueDiagnostics(diags, pb.Diagnostics...)
		merged[idx] = ep
	}
	return merged, conflict, strings.Join(conflictNotes, "；"), diags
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
	mergedParts, partConflict, partConflictNote, partDiags := mergeExtractedPartsAtomically(
		existing.Parts, incoming.Parts,
		existing.AnswerSource, incoming.AnswerSource,
		existing.AnswerEvidencePages, incoming.AnswerEvidencePages,
	)
	out.Parts = mergedParts
	mergedAns := mergeAtomicAnswerBundles(
		atomicAnswerBundle{
			Answer: existing.AnswerLatex, Analysis: existing.AnalysisLatex,
			Source: existing.AnswerSource, HasPartAnswer: hasPartsAnswerContent(existing.Parts),
			EvidencePages: existing.AnswerEvidencePages,
			Conflict:      existing.AnswerConflict, ConflictNote: existing.AnswerConflictNote,
			Diagnostics: existing.MergeDiagnostics,
		},
		atomicAnswerBundle{
			Answer: incoming.AnswerLatex, Analysis: incoming.AnalysisLatex,
			Source: incoming.AnswerSource, HasPartAnswer: hasPartsAnswerContent(incoming.Parts),
			EvidencePages: incoming.AnswerEvidencePages,
			Conflict:      incoming.AnswerConflict, ConflictNote: incoming.AnswerConflictNote,
			Diagnostics: incoming.MergeDiagnostics,
		},
		"stem",
	)
	out.AnswerLatex = mergedAns.Answer
	out.AnalysisLatex = mergedAns.Analysis
	out.AnswerSource = mergedAns.Source
	out.AnswerEvidencePages = mergedAns.EvidencePages
	out.AnswerConflict = mergedAns.Conflict || partConflict
	out.AnswerConflictNote = mergedAns.ConflictNote
	out.MergeDiagnostics = appendUniqueDiagnostics(mergedAns.Diagnostics, partDiags...)
	if partConflictNote != "" {
		if out.AnswerConflictNote == "" {
			out.AnswerConflictNote = partConflictNote
		} else if !strings.Contains(out.AnswerConflictNote, partConflictNote) {
			out.AnswerConflictNote = out.AnswerConflictNote + "；" + partConflictNote
		}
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
