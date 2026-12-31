package grader

import (
	"regexp"
	"strings"
)

// Token boundaries matter: for example, \sin x and \sinx, or 1 2 and 12.
// Keep delimiters inside a formula, signs, case, units and inequality symbols.
var readingTokens = regexp.MustCompile(`\\[a-zA-Z]+|\\.|[0-9]+|[^\s\x{3000}\x{00A0}]`)
var readingFont = regexp.MustCompile(`\\(?:mathrm|text)\{([a-zA-Z]+)\}`)
var readingScript = regexp.MustCompile(`([\^_])\{([a-zA-Z0-9])\}`)

var layoutIssue = regexp.MustCompile("(?i)排版|空白|空格|等价|括号|格式|latex|spacing|formatting")
var uncertainReading = regexp.MustCompile("(?i)看不清|不清晰|难辨|模糊|涂改|存疑|疑似|不确定|无法|低置信|需核|uncertain|unclear|ambiguous|illegible")
var substantiveIssue = regexp.MustCompile("(?i)不等价|并非等价|非等价|错误|有误|不正确|不规范|不完整|不符合|扣分|失分|漏写|遗漏|缺少|缺失|not equivalent|incorrect|invalid|missing|deduct")
var readingDegNorm = regexp.MustCompile(`(?:\^\{\\circ\}|\^\\circ|\\circ)`)
var readingNumDeg = regexp.MustCompile(`(\d)\s*度`)

func hasUncertainReading(text string) bool {
	return uncertainReading.MatchString(stripNegatedConcernClauses(text))
}

func hasReadingConcern(text string) bool {
	cleaned := stripNegatedConcernClauses(text)
	return uncertainReading.MatchString(cleaned) || substantiveIssue.MatchString(cleaned)
}

func (out *rawRecheckOutput) onlyLayoutIssues() bool {
	if (out.Reason != "" && out.Reason != "reading_diff") || hasReadingConcern(out.Comment) {
		return false
	}
	if len(out.Issues) == 0 {
		return layoutIssue.MatchString(out.Comment) || (out.Reason == "reading_diff" && strings.TrimSpace(out.Comment) == "")
	}
	for _, issue := range out.Issues {
		if !layoutIssue.MatchString(issue) || hasReadingConcern(issue) {
			return false
		}
	}
	return true
}

func normalizeReading(raw string) string {
	s := strings.TrimSpace(raw)
	for _, pair := range [][2]string{{"$$", "$$"}, {"$", "$"}, {"\\(", "\\)"}, {"\\[", "\\]"}} {
		if len(s) > len(pair[0])+len(pair[1]) && strings.HasPrefix(s, pair[0]) && strings.HasSuffix(s, pair[1]) {
			s = s[len(pair[0]) : len(s)-len(pair[1])]
			break
		}
	}
	s = readingFont.ReplaceAllString(s, " $1 ")
	s = readingDegNorm.ReplaceAllString(s, "°")
	s = readingNumDeg.ReplaceAllString(s, "$1°")
	s = readingScript.ReplaceAllString(s, "$1$2 ")
	var tokens []string
	for _, tok := range readingTokens.FindAllString(s, -1) {
		switch tok {
		case "\\left", "\\right", "\\,", "\\!", "\\;", "\\:", "\\ ", "\\quad", "\\qquad", "\\displaystyle", "\\textstyle":
			continue
		case "\\dfrac", "\\tfrac":
			tok = "\\frac"
		case "\\triangle", "\\Delta":
			tok = "△"
		case "\\cong", "≅":
			tok = "≌"
		case "\\sim", "∼":
			tok = "∽"
		case "\\angle":
			tok = "∠"
		case "（":
			tok = "("
		case "）":
			tok = ")"
		case "−":
			tok = "-"
		}
		tokens = append(tokens, tok)
	}
	// Strip grouping only around the entire expression. Parentheses around
	// tuples or intervals and any grouping within the expression are material.
	for layer := 0; layer < 8 && len(tokens) > 2; layer++ {
		first, last := tokens[0], tokens[len(tokens)-1]
		if !(first == "{" && last == "}" || first == "(" && last == ")") {
			break
		}
		depth := 0
		for _, tok := range tokens[:len(tokens)-1] {
			switch tok {
			case first:
				depth++
			case last:
				depth--
			case ",", "，", ";", "；":
				return strings.Join(tokens, "\x00")
			}
			if depth <= 0 {
				return strings.Join(tokens, "\x00")
			}
		}
		if depth != 1 {
			break
		}
		tokens = tokens[1 : len(tokens)-1]
	}
	return strings.Join(tokens, "\x00")
}

func differentReadings(a, b string) bool {
	return strings.TrimSpace(a) != "" && strings.TrimSpace(b) != "" && normalizeReading(a) != normalizeReading(b)
}
