package extract

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

var answerLatexReplacer = strings.NewReplacer(
	"$$", "",
	"$", "",
	`\(`, "",
	`\)`, "",
	`\[`, "",
	`\]`, "",
	`\dfrac`, `\frac`,
	`\tfrac`, `\frac`,
	`^{\circ}`, "°",
	`^\circ`, "°",
	`\circ`, "°",
	`\left`, "",
	`\right`, "",
	`\,`, "",
	`\;`, "",
	`\!`, "",
	`\:`, "",
	"，", ",",
	"。", ".",
	"；", ";",
	"：", ":",
	"（", "(",
	"）", ")",
	"！", "!",
	"？", "?",
	"【", "[",
	"】", "]",
	"、", ",",
	"“", `"`,
	"”", `"`,
	"‘", "'",
	"’", "'",
)

var narrativeProofKeywords = []string{
	"证明", "求证", "作图", "垂直平分线", "角平分线",
	"如图所示", "如图", "见解析", "见解答", "理由如下",
	"作线段", "作射线", "延长", "连接", "过点", "以点", "为圆心", "交于点",
	"因为", "所以", "同理", "综上", "证毕", "即证", "尺规", "画图", "描点", "连线",
}

func isASCIIAlphaNum(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
}

func normalizeAnswerForCompare(s string) string {
	t := answerLatexReplacer.Replace(norm.NFKC.String(strings.TrimSpace(s)))
	var b strings.Builder
	b.Grow(len(t))
	pendingSpace := false
	var lastWritten rune
	for _, r := range t {
		if unicode.IsSpace(r) {
			if lastWritten != 0 {
				pendingSpace = true
			}
			continue
		}
		if pendingSpace {
			if isASCIIAlphaNum(lastWritten) && isASCIIAlphaNum(r) {
				b.WriteByte(' ')
			}
			pendingSpace = false
		}
		b.WriteRune(r)
		lastWritten = r
	}
	return b.String()
}

func isNarrativeOrProofAnswer(ans string) bool {
	s := norm.NFKC.String(strings.TrimSpace(ans))
	if s == "" {
		return false
	}
	for _, kw := range narrativeProofKeywords {
		if strings.Contains(s, kw) {
			return true
		}
	}
	compact := normalizeAnswerForCompare(s)
	if len([]rune(compact)) <= 36 {
		return false
	}
	hanCount := 0
	for _, r := range compact {
		if unicode.Is(unicode.Han, r) {
			hanCount++
			if hanCount >= 6 {
				return true
			}
		}
	}
	return false
}

func appendUniqueDiagnostics(base []MergeDiagnostic, extra ...MergeDiagnostic) []MergeDiagnostic {
	out := append([]MergeDiagnostic(nil), base...)
	for _, d := range extra {
		dup := false
		for _, ex := range out {
			if ex.Scope == d.Scope && ex.Kind == d.Kind && ex.Kept == d.Kept && ex.Candidate == d.Candidate && ex.Detail == d.Detail {
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, d)
		}
	}
	return out
}
