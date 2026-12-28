package pool

import (
	"regexp"
	"strings"
	"unicode"
)

// Kept in sync with search_normalize, search_math and search_terms. The Go
// builder consumes plain text. Example searches read normalized_text from
// search_documents so search_diagram is the sole projection of diagram JSON.
type mathDocument struct {
	Text     string
	Terms    []string
	Keys     []string
	Template string
}

var (
	superDigits   = regexp.MustCompile(`[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+`)
	subDigits     = regexp.MustCompile(`[₀₁₂₃₄₅₆₇₈₉₋₊]+`)
	wordTokens    = regexp.MustCompile(`[一-鿿]+|[a-zA-Z0-9]+`)
	formulaTokens = regexp.MustCompile(`求最小值|求最大值|[a-zA-Z0-9_\\^+*/=<>≤≥(){}.[\]∈∞-]+(?:[ \t]*[-+*/=^<>≤≥∈][ \t]*[a-zA-Z0-9_\\^+*/=<>≤≥(){}.[\]∈∞-]+)*`)
	constants     = regexp.MustCompile(`[0-9]+(?:\.[0-9]+)?`)
)

func buildMathDocument(fields ...string) mathDocument {
	text := superDigits.ReplaceAllString(strings.Join(fields, " "), "^$0")
	text = subDigits.ReplaceAllString(text, "_$0")
	text = strings.Map(func(r rune) rune {
		for i, c := range []rune("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺₀₁₂₃₄₅₆₇₈₉₋₊−（），") {
			if r == c {
				return rune("0123456789-+0123456789-+-(),"[i])
			}
		}
		return r
	}, text)
	doc := mathDocument{Text: text, Keys: []string{}}
	for _, segment := range wordTokens.FindAllString(text, -1) {
		rs := []rune(segment)
		doc.Terms = append(doc.Terms, truncateRunes(segment, 128))
		if unicode.Is(unicode.Han, rs[0]) {
			for i := 1; i < len(rs); i++ {
				doc.Terms = append(doc.Terms, string(rs[i-1:i+1]))
			}
		}
	}
	for _, token := range formulaTokens.FindAllString(text, -1) {
		doc.Keys = append(doc.Keys, truncateRunes(strings.Join(strings.Fields(token), ""), 512))
	}
	doc.Template = constants.ReplaceAllString(text, "#")
	return doc
}
