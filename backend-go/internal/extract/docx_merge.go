package extract

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"golang.org/x/text/unicode/norm"
)

var (
	reDocxLeadingInt   = regexp.MustCompile(`^(?:第\s*)?(\d{1,4})`)
	reDocxBareStemStub = regexp.MustCompile(`^第\s*[^\s]{1,32}\s*题$`)
)

func leadingQuestionInt(rawNo string) (int, bool) {
	s := strings.TrimSpace(norm.NFKC.String(rawNo))
	m := reDocxLeadingInt.FindStringSubmatch(s)
	if len(m) < 2 {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	return n, err == nil
}

func isDocxPlaceholderStem(stem string) bool {
	s := strings.TrimSpace(stem)
	return s == "" || s == "（Word 试卷内容）" || reDocxBareStemStub.MatchString(s)
}

func docxStemsOverlap(first, second string) bool {
	if isDocxPlaceholderStem(first) || isDocxPlaceholderStem(second) {
		return false
	}
	if overlapStems(first, second) {
		return true
	}
	normalize := func(stem string) string {
		return reMultiSpace.ReplaceAllString(agent.NormalizeLatexForSearch(stem, nil), "")
	}
	a, b := normalize(first), normalize(second)
	if a == "" || b == "" {
		return false
	}
	ra, rb := []rune(a), []rune(b)
	if len(ra) >= 8 && strings.Contains(b, a) {
		return true
	}
	if len(rb) >= 8 && strings.Contains(a, b) {
		return true
	}
	return false
}

func mergeDocxBoundaryDuplicate(prev, incoming PreparedDocxQuestion) PreparedDocxQuestion {
	out := prev
	if len([]rune(incoming.StemLatex)) > len([]rune(prev.StemLatex)) {
		out.StemLatex = incoming.StemLatex
		out.NormalizedText = incoming.NormalizedText
	}
	if len(incoming.OptionsJson) > len(prev.OptionsJson) {
		out.OptionsJson = incoming.OptionsJson
		out.StructuredOptions = incoming.StructuredOptions
		if incoming.OptionLayout != "" && incoming.OptionLayout != "auto" {
			out.OptionLayout = incoming.OptionLayout
		}
	}
	mergedParts, partConflict, _, partDiags := mergeExtractedPartsAtomically(
		prev.Parts, incoming.Parts, prev.AnswerSource, incoming.AnswerSource, nil, nil,
	)
	out.Parts = mergedParts
	mergedAns := mergeAtomicAnswerBundles(
		atomicAnswerBundle{
			Answer: prev.AnswerLatex, Analysis: prev.AnalysisLatex,
			Source: prev.AnswerSource, HasPartAnswer: hasPartsAnswerContent(prev.Parts),
			Conflict: prev.AnswerConflict, Diagnostics: prev.MergeDiagnostics,
		},
		atomicAnswerBundle{
			Answer: incoming.AnswerLatex, Analysis: incoming.AnalysisLatex,
			Source: incoming.AnswerSource, HasPartAnswer: hasPartsAnswerContent(incoming.Parts),
			Conflict: incoming.AnswerConflict, Diagnostics: incoming.MergeDiagnostics,
		},
		"stem",
	)
	out.AnswerLatex = mergedAns.Answer
	out.AnalysisLatex = mergedAns.Analysis
	out.AnswerSource = mergedAns.Source
	out.AnswerConflict = mergedAns.Conflict || partConflict
	out.MergeDiagnostics = appendUniqueDiagnostics(mergedAns.Diagnostics, partDiags...)
	if out.FigureImageID == "" && incoming.FigureImageID != "" {
		out.FigureImageID = incoming.FigureImageID
		out.FigureKind = incoming.FigureKind
		out.figureUnknown = incoming.figureUnknown
		out.cleanIllustration = incoming.cleanIllustration
	}
	if out.MaxScore == 0 && incoming.MaxScore > 0 {
		out.MaxScore = incoming.MaxScore
	}
	return out
}

// mergeDocxAIBatch merges a subsequent chunk's questions into merged without dropping
// multi-module resets (e.g. Module 1 ending at "8." followed by Module 2 starting at "1.").
// Only an authentic contiguous suffix-prefix overlap across adjacent chunks with matching
// question numbers, non-regressing numbers, and overlapping core stems is deduplicated.
func mergeDocxAIBatch(merged []PreparedDocxQuestion, prevChunkStart int, batch []PreparedDocxQuestion) []PreparedDocxQuestion {
	prevLen := len(merged)
	if len(batch) == 0 || prevChunkStart >= prevLen {
		return append(merged, batch...)
	}
	maxOverlap := min(3, prevLen-prevChunkStart, len(batch))
	matchedK := 0
	for k := maxOverlap; k >= 1; k-- {
		ok := true
		prevNum := -1
		for off := 0; off < k; off++ {
			a := merged[prevLen-k+off]
			b := batch[off]
			if NormalizeQuestionNo(a.No) != NormalizeQuestionNo(b.No) || !docxStemsOverlap(a.StemLatex, b.StemLatex) {
				ok = false
				break
			}
			if curNum, hasNum := leadingQuestionInt(a.No); hasNum {
				if prevNum >= 0 && curNum < prevNum {
					ok = false
					break
				}
				prevNum = curNum
			}
		}
		if ok {
			matchedK = k
			break
		}
	}
	for off := 0; off < matchedK; off++ {
		idx := prevLen - matchedK + off
		merged[idx] = mergeDocxBoundaryDuplicate(merged[idx], batch[off])
	}
	return append(merged, batch[matchedK:]...)
}
