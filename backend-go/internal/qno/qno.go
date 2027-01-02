package qno

import (
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

var (
	reSpaces             = regexp.MustCompile(`\s+`)
	reDoubleParen        = regexp.MustCompile(`\(\((\d+)\)\)`)
	reWrapCircledBracket = regexp.MustCompile(`\(\[(\d+)\]\)`)
	reDoubleBracket      = regexp.MustCompile(`\[\[(\d+)\]\]`)
	reMultiDot           = regexp.MustCompile(`\.{2,}`)
	dotReplacer          = strings.NewReplacer("、", ".", "。", ".", "．", ".")
	rePlaceholderQNo     = regexp.MustCompile(`(?i)^(?:未识别|未知|不明|无法识别|无题号|未标|待定|待确认|none|null|unknown|n/?a|\?+|？+)(?:题号?|题)?$`)
	rePlaceholderQSubstr = regexp.MustCompile(`(?i)未识别题号|未知题号|无法识别题号|题号不明|无题号`)
)

// IsPlaceholderQuestionNo detects unrecognized/placeholder question numbers emitted when stems or numbers are cut off.
func IsPlaceholderQuestionNo(raw string) bool {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, "\x00", ""))
	if cleaned == "" {
		return true
	}
	if rePlaceholderQNo.MatchString(cleaned) || rePlaceholderQSubstr.MatchString(cleaned) {
		return true
	}
	bare := CanonicalSlotNo(cleaned)
	return bare == "" || rePlaceholderQNo.MatchString(bare) || rePlaceholderQSubstr.MatchString(bare)
}

// DisplayBareNo normalizes circled/parenthesized/fullwidth numerals and whitespace
// identically to packages/schema/src/questionNo.ts normalizeQuestionNo.
// Content fingerprints in papers/pool/figures MUST use DisplayBareNo to preserve hash parity.
func DisplayBareNo(raw string) string {
	var b strings.Builder
	for _, ch := range raw {
		switch {
		case ch >= 0x2460 && ch <= 0x2473:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2460 + 1)))
			b.WriteByte(')')
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2474 + 1)))
			b.WriteByte(')')
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteByte('.')
			b.WriteString(strconv.Itoa(int(ch - 0x2488 + 1)))
		default:
			b.WriteRune(ch)
		}
	}
	s := norm.NFKC.String(b.String())
	s = reSpaces.ReplaceAllString(s, "")
	return reDoubleParen.ReplaceAllString(s, "($1)")
}

// CanonicalSlotNo normalizes a question or sub-question number into a canonical lookup key
// across grading, consensus, reporting, mistake sync, promotion, and exports:
//   - strips NUL bytes and applies DisplayBareNo (circled numerals, NFKC, whitespace, ((n))->(n))
//   - folds ASCII/fullwidth letters to lowercase ("1A" == "1a")
//   - normalizes internal CJK separators ("、", "。", "．") to "." (never "", so "1、2" -> "1.2" != "12")
//   - strips outer presentation wrappers ("第...题") and leading/trailing dots ("18." == "第18题" == "18", while "18.1" stays "18.1")
func CanonicalSlotNo(raw string) string {
	clean := strings.ReplaceAll(raw, "\x00", "")
	s := strings.ToLower(DisplayBareNo(clean))
	s = dotReplacer.Replace(s)
	s = reMultiDot.ReplaceAllString(s, ".")
	s = strings.Trim(s, ".")
	if strings.HasPrefix(s, "第") && strings.HasSuffix(s, "题") {
		inner := strings.TrimSuffix(strings.TrimPrefix(s, "第"), "题")
		s = strings.Trim(inner, ".")
	} else {
		s = strings.TrimPrefix(s, "第")
		s = strings.TrimSuffix(s, "题")
		s = strings.Trim(s, ".")
	}
	return s
}

// PartSubKey normalizes a composite sub-question label while preserving the circled-numeral
// sub-tier (①..⑳ -> [1]..[20]) distinct from parenthesized numerals ((1)..(20) / ⑴..⒇ -> (1)..(20)).
// This prevents "(1)" and "①" (or "18(1)(1)" and "18(1)①") under the same parent from colliding
// while keeping DisplayBareNo and CanonicalSlotNo backward-compatible for external callers.
func PartSubKey(raw string) string {
	clean := strings.ReplaceAll(raw, "\x00", "")
	var b strings.Builder
	for _, ch := range clean {
		switch {
		case ch >= 0x2460 && ch <= 0x2473:
			b.WriteByte('[')
			b.WriteString(strconv.Itoa(int(ch - 0x2460 + 1)))
			b.WriteByte(']')
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2474 + 1)))
			b.WriteByte(')')
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteByte('.')
			b.WriteString(strconv.Itoa(int(ch - 0x2488 + 1)))
		default:
			b.WriteRune(ch)
		}
	}
	s := norm.NFKC.String(b.String())
	s = reSpaces.ReplaceAllString(s, "")
	s = reDoubleParen.ReplaceAllString(s, "($1)")
	s = reWrapCircledBracket.ReplaceAllString(s, "[$1]")
	s = reDoubleBracket.ReplaceAllString(s, "[$1]")
	s = strings.ToLower(s)
	s = dotReplacer.Replace(s)
	s = reMultiDot.ReplaceAllString(s, ".")
	s = strings.Trim(s, ".")
	if strings.HasPrefix(s, "第") && strings.HasSuffix(s, "题") {
		inner := strings.TrimSuffix(strings.TrimPrefix(s, "第"), "题")
		s = strings.Trim(inner, ".")
	} else {
		s = strings.TrimPrefix(s, "第")
		s = strings.TrimSuffix(s, "题")
		s = strings.Trim(s, ".")
	}
	return s
}
