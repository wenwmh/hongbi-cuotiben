package exports

import (
	"regexp"
	"sort"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// CollectedAnswerEntry represents a deduplicated answer-appendix entry.
type CollectedAnswerEntry struct {
	Heading            string
	MaxScore           float64
	StudentWrongLatex  string
	AnswerLatex        string
	AnalysisLatex      string
	RubricSummaryLines []string
}

var (
	reNormPartScore = regexp.MustCompile(`\[\s*\d+(?:\.\d+)?\s*分\s*\]`)
	reParMacro      = regexp.MustCompile(`\\par\b`)
	reMultiSpace    = regexp.MustCompile(`\s+`)
	reSolPrefix     = regexp.MustCompile(`^\s*(?:参考答案|标准答案|答案|解析|答|解)\s*[:：]\s*`)
	reSolMarker     = regexp.MustCompile(`(?:[（(]\s*\d+\s*[）)]\s*[\x{2460}-\x{2473}]?|[\x{2460}-\x{2473}])(?:\s*(?:答|解)\s*[:：])?`)
	reSolSep        = regexp.MustCompile(`[\s;；,，。:：、]+`)
)

func normalizeForDedupe(raw string) string {
	s := norm.NFKC.String(raw)
	s = strings.NewReplacer("（", "(", "）", ")").Replace(s)
	s = reNormPartScore.ReplaceAllString(s, "")
	s = reParMacro.ReplaceAllString(s, "")
	s = reMultiSpace.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

// StripDuplicatePartsFromStem removes flattened duplicate sub-question suffixes
// from legacy parent stems so composite parts are printed exactly once.
func StripDuplicatePartsFromStem(stemLatex string, parts []QuestionPart) string {
	trimmed := strings.TrimSpace(stemLatex)
	if trimmed == "" || len(parts) == 0 {
		return trimmed
	}
	firstLabel := FormatPartNo(parts[0].PartNo)
	firstNorm := normalizeForDedupe(parts[0].StemLatex)
	if firstNorm == "" {
		return trimmed
	}
	var withLbl, noLbl strings.Builder
	for _, p := range parts {
		withLbl.WriteString(normalizeForDedupe(FormatPartNo(p.PartNo) + p.StemLatex))
		noLbl.WriteString(normalizeForDedupe(p.StemLatex))
	}
	fullWith := withLbl.String()
	fullNo := noLbl.String()
	stemNorm := normalizeForDedupe(trimmed)
	firstWithNorm := normalizeForDedupe(firstLabel + parts[0].StemLatex)
	if stemNorm == fullWith || stemNorm == fullNo ||
		(len(parts) == 1 && (stemNorm == firstWithNorm || stemNorm == firstNorm)) {
		return ""
	}
	lines := strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n")
	for i := range lines {
		tailNorm := normalizeForDedupe(strings.Join(lines[i:], "\n"))
		if tailNorm == "" {
			continue
		}
		if matchesAllParts(tailNorm, fullWith, fullNo, firstWithNorm, parts) {
			return strings.TrimSpace(strings.Join(lines[:i], "\n"))
		}
	}
	return trimmed
}

func matchesAllParts(tailNorm, fullWith, fullNo, firstWithNorm string, parts []QuestionPart) bool {
	if tailNorm == fullWith || tailNorm == fullNo {
		return true
	}
	if len(fullWith) >= 4 && strings.HasPrefix(tailNorm, firstWithNorm) {
		for _, p := range parts {
			pn := normalizeForDedupe(p.StemLatex)
			if pn != "" && !strings.Contains(tailNorm, pn) {
				return false
			}
		}
		return true
	}
	return false
}

func normalizeAnswerPayloadForDedupe(raw string) string {
	s := reSolPrefix.ReplaceAllString(raw, "")
	s = reSolMarker.ReplaceAllString(s, " ")
	s = reNormPartScore.ReplaceAllString(s, " ")
	s = norm.NFKC.String(s)
	s = strings.NewReplacer("（", "(", "）", ")").Replace(s)
	s = reParMacro.ReplaceAllString(s, "")
	s = reSolSep.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

func isParentTextDuplicatedByParts(parentText string, partTexts []string) bool {
	if normalizeForDedupe(parentText) == "" {
		return true
	}
	nonEmpty := make([]string, 0, len(partTexts))
	for _, t := range partTexts {
		if n := normalizeForDedupe(t); n != "" {
			nonEmpty = append(nonEmpty, n)
		}
	}
	if len(nonEmpty) == 0 {
		return false
	}
	normParent := normalizeForDedupe(parentText)
	for _, p := range nonEmpty {
		if p == normParent {
			return true
		}
	}
	parentPayload := normalizeAnswerPayloadForDedupe(parentText)
	if parentPayload == "" {
		return true
	}
	payloads := make([]string, 0, len(partTexts))
	for _, t := range partTexts {
		if p := normalizeAnswerPayloadForDedupe(t); p != "" {
			payloads = append(payloads, p)
		}
	}
	if len(payloads) == 0 {
		return false
	}
	for _, p := range payloads {
		if p == parentPayload {
			return true
		}
	}
	if strings.Join(payloads, "") == parentPayload {
		return true
	}
	sort.Slice(payloads, func(i, j int) bool { return len(payloads[i]) > len(payloads[j]) })
	stripped := parentPayload
	for _, p := range payloads {
		if idx := strings.Index(stripped, p); idx != -1 {
			stripped = stripped[:idx] + stripped[idx+len(p):]
		}
	}
	return stripped == ""
}

// CollectAnswerEntries builds the deduplicated 卷末参考答案与解析 list,
// strictly preserving valid falsy-looking answers such as "0".
func CollectAnswerEntries(questions []ExportQuestion, opts RenderOptions) []CollectedAnswerEntry {
	var entries []CollectedAnswerEntry
	for _, q := range questions {
		baseHeading := FormatQuestionHeading(q.No)
		studentWrong := ""
		if opts.IncludeStudentWrong && q.StudentRecord != nil {
			studentWrong = strings.TrimSpace(q.StudentRecord.StudentAnswerLatex)
		}
		parentAns := strings.TrimSpace(q.AnswerLatex)
		parentAna := ""
		if opts.IncludeAnalysis {
			parentAna = strings.TrimSpace(q.AnalysisLatex)
		}
		rubricLines := formatRubricSummary(q.Rubric)
		var partsWithSol []QuestionPart
		for _, p := range q.Parts {
			pAns := strings.TrimSpace(p.AnswerLatex)
			pAna := ""
			if opts.IncludeAnalysis {
				pAna = strings.TrimSpace(p.AnalysisLatex)
			}
			if pAns != "" || pAna != "" {
				partsWithSol = append(partsWithSol, p)
			}
		}
		if len(partsWithSol) > 0 {
			pAnsList := make([]string, 0, len(partsWithSol))
			pAnaList := make([]string, 0, len(partsWithSol))
			for _, p := range partsWithSol {
				pAnsList = append(pAnsList, p.AnswerLatex)
				if opts.IncludeAnalysis {
					pAnaList = append(pAnaList, p.AnalysisLatex)
				}
			}
			nonDupAns := parentAns
			if isParentTextDuplicatedByParts(parentAns, pAnsList) {
				nonDupAns = ""
			}
			nonDupAna := parentAna
			if isParentTextDuplicatedByParts(parentAna, pAnaList) {
				nonDupAna = ""
			}
			if studentWrong != "" || nonDupAns != "" || nonDupAna != "" || len(rubricLines) > 0 {
				entries = append(entries, CollectedAnswerEntry{
					Heading:            baseHeading,
					MaxScore:           q.MaxScore,
					StudentWrongLatex:  studentWrong,
					AnswerLatex:        nonDupAns,
					AnalysisLatex:      nonDupAna,
					RubricSummaryLines: rubricLines,
				})
			}
			for _, p := range partsWithSol {
				pAna := ""
				if opts.IncludeAnalysis {
					pAna = strings.TrimSpace(p.AnalysisLatex)
				}
				entries = append(entries, CollectedAnswerEntry{
					Heading:            baseHeading + " " + FormatPartNo(p.PartNo),
					MaxScore:           p.MaxScore,
					AnswerLatex:        strings.TrimSpace(p.AnswerLatex),
					AnalysisLatex:      pAna,
					RubricSummaryLines: formatRubricSummary(p.Rubric),
				})
			}
		} else if studentWrong != "" || parentAns != "" || parentAna != "" || len(rubricLines) > 0 {
			entries = append(entries, CollectedAnswerEntry{
				Heading:            baseHeading,
				MaxScore:           q.MaxScore,
				StudentWrongLatex:  studentWrong,
				AnswerLatex:        parentAns,
				AnalysisLatex:      parentAna,
				RubricSummaryLines: rubricLines,
			})
		}
	}
	return entries
}
