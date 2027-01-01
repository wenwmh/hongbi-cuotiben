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
	HasSubpartAnswers  bool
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
	// Step 2: single-line inline suffix detection (e.g. "已知 $f(x)=x^2$。(1) 求最小值；(2) 求单调区间")
	escapedLbl := regexp.QuoteMeta(firstLabel)
	escapedLbl = strings.NewReplacer(`\(`, `[（(]`, `\)`, `[）)]`).Replace(escapedLbl)
	if inlineRe, err := regexp.Compile(`(?:^|[\s。；：，,.;:?!？！])(` + escapedLbl + `)`); err == nil {
		for _, loc := range inlineRe.FindAllStringSubmatchIndex(trimmed, -1) {
			if len(loc) < 4 || loc[2] < 0 {
				continue
			}
			startIdx := loc[2]
			tailNorm := normalizeForDedupe(trimmed[startIdx:])
			if tailNorm == "" {
				continue
			}
			if matchesAllParts(tailNorm, fullWith, fullNo, firstWithNorm, parts) {
				return strings.TrimSpace(trimmed[:startIdx])
			}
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

func stripSolutionMarkersBeforeNFKC(raw string) string {
	s := reSolPrefix.ReplaceAllString(raw, "")
	locs := reSolMarker.FindAllStringIndex(s, -1)
	if len(locs) == 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		// Emulate JS negative lookbehind (?<![A-Za-z0-9\\]) to protect math calls like f(1), g(2), A(1).
		if start > 0 {
			prev := s[start-1]
			if (prev >= 'A' && prev <= 'Z') || (prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9') || prev == '\\' {
				continue
			}
		}
		b.WriteString(s[last:start])
		b.WriteByte(' ')
		last = end
	}
	b.WriteString(s[last:])
	return b.String()
}

func normalizeAnswerPayloadForDedupe(raw string) string {
	s := stripSolutionMarkersBeforeNFKC(raw)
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
		parentAns := ""
		parentAna := ""
		var rubricLines []string
		var partsWithSol []QuestionPart
		if opts.ShowAnswers {
			parentAns = strings.TrimSpace(q.AnswerLatex)
			if opts.IncludeAnalysis {
				parentAna = strings.TrimSpace(q.AnalysisLatex)
			}
			rubricLines = formatRubricSummary(q.Rubric)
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
					HasSubpartAnswers:  true,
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
