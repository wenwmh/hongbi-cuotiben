package papers

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

var (
	cnDigit = map[rune]int{
		'零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4,
		'五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
	}
	romanSubIdx = map[string]int{
		"i": 1, "ii": 2, "iii": 3, "iv": 4, "v": 5, "vi": 6,
		"vii": 7, "viii": 8, "ix": 9, "x": 10, "xi": 11, "xii": 12,
	}
	reCnNum           = regexp.MustCompile(`^[零〇一二三四五六七八九十百]+$`)
	reSortTokens      = regexp.MustCompile(`\d+|[零〇一二三四五六七八九十百]+|[ivxIVX]+|[a-zA-Z]+`)
	reDigitsOnly      = regexp.MustCompile(`^\d+$`)
	reRomanASCII      = regexp.MustCompile(`^[IVX]+$`)
	reStripPrefixNo   = regexp.MustCompile(`^第\s*`)
	reStripSuffixNo   = regexp.MustCompile(`\s*题$`)
	reSectionQ        = regexp.MustCompile(`^([零〇一二三四五六七八九十百]+\s*、\s*\d+)\s*(.*)$`)
	reMainQ           = regexp.MustCompile(`^(\d+|[零〇一二三四五六七八九十百]+)\s*(.+)$`)
	reBracketSub      = regexp.MustCompile(`^[（(\[【]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z]|[零〇一二三四五六七八九十百]+)\s*[)）\]】](.*)$`)
	reSepSub          = regexp.MustCompile(`^[-._、/]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z])(.*)$`)
	reCircledSub      = regexp.MustCompile(`^([①-⑳])(.*)$`)
	reLetterSub       = regexp.MustCompile(`^([a-fA-F])$`)
	reNaturalStart    = regexp.MustCompile(`^(?:\d+|[零〇一二三四五六七八九十百]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+(?:$|[^a-zA-Z]))`)
	reLeadingSubMark  = regexp.MustCompile(`^(?:[（(\[【]\s*(?:\d+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z]|[一二三四五六七八九十]+)\s*[)）\]】]|[①-⑳]|第\s*[（(]?\s*(?:\d+|[一二三四五六七八九十]+)\s*[)）]?\s*问|\d+\s*(?:[)）]|[、．]|\.(?:[^0-9]|$)))`)
	reLeadingFirstSub = regexp.MustCompile(`^(?:[（(\[【]\s*(?:1|①|Ⅰ|ⅰ|i|I|一|a|A)\s*[)）\]】]|①|第\s*[（(]?\s*(?:1|一)\s*[)）]?\s*问|1\s*(?:[)）]|[、．]|\.(?:[^0-9]|$)))`)
	reFirstSubBadSuf  = regexp.MustCompile(`^(?:所示|可知|可得|得|[，,、。；：？！;:?!)）\]】=+\-*/])`)
	reFirstSubBadPre  = regexp.MustCompile(`(?:如图|图|表|条件|式|命题|步骤|材料|结论|方程|不等式|[a-zA-Z0-9])[ \t]*$`)
	rePlainNumList    = regexp.MustCompile(`^\d+(?:\s*、\s*\d+)+(?:\s|$|[，,。；])`)
	reAskMarker       = regexp.MustCompile(`^第\s*[（(]?\s*(\d+|[零〇一二三四五六七八九十百]+)\s*[)）]?\s*问`)
	reNumSepMarker    = regexp.MustCompile(`^(\d+)\s*(?:[)）]|[、．]|\.(?:[^0-9]|$))`)
	reBeginEnv        = regexp.MustCompile(`^\\begin\s*\{[^}]+\}`)
	reEndEnv          = regexp.MustCompile(`^\\end\s*\{[^}]+\}`)
)

type parsedHierNo struct {
	raw        string
	parentNo   string
	normParent string
	subLabel   string
	subIndex   int
	hasSubIdx  bool
}

func parseChineseNumber(raw string) (int, bool) {
	if !reCnNum.MatchString(raw) {
		return 0, false
	}
	if !strings.ContainsAny(raw, "十百") {
		val := 0
		for _, ch := range raw {
			d, ok := cnDigit[ch]
			if !ok {
				return 0, false
			}
			val = val*10 + d
		}
		return val, true
	}
	total, cur := 0, 0
	hasCur := false
	for _, ch := range raw {
		if d, ok := cnDigit[ch]; ok {
			cur = d
			hasCur = true
		} else if ch == '百' {
			if !hasCur {
				cur = 1
			}
			total += cur * 100
			cur, hasCur = 0, false
		} else if ch == '十' {
			if !hasCur {
				cur = 1
			}
			total += cur * 10
			cur, hasCur = 0, false
		} else {
			return 0, false
		}
	}
	if hasCur {
		total += cur
	}
	return total, true
}

func normalizeWidthPreservingCircled(raw string) string {
	var b strings.Builder
	for _, ch := range raw {
		switch {
		case ch >= 0xff10 && ch <= 0xff19:
			b.WriteRune(ch - 0xff10 + '0')
		case ch >= 0xff21 && ch <= 0xff3a:
			b.WriteRune(ch - 0xff21 + 'A')
		case ch >= 0xff41 && ch <= 0xff5a:
			b.WriteRune(ch - 0xff41 + 'a')
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteString(fmt.Sprintf("(%d)", ch-0x2474+1))
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteString(fmt.Sprintf(".%d", ch-0x2488+1))
		case ch == '\u3000':
			b.WriteByte(' ')
		default:
			b.WriteRune(ch)
		}
	}
	return b.String()
}

type sortAtom struct {
	isNum bool
	num   int
	str   string
}

func paperQuestionSortKey(raw string) []sortAtom {
	var b strings.Builder
	for _, ch := range raw {
		switch {
		case ch >= 0x2460 && ch <= 0x2473:
			b.WriteString(fmt.Sprintf("(%d)", ch-0x2460+1))
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteString(fmt.Sprintf("(%d)", ch-0x2474+1))
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteString(fmt.Sprintf(".%d", ch-0x2488+1))
		case ch >= 0x2160 && ch <= 0x216b:
			b.WriteString(fmt.Sprintf("(%d)", ch-0x2160+1))
		case ch >= 0x2170 && ch <= 0x217b:
			b.WriteString(fmt.Sprintf("(%d)", ch-0x2170+1))
		default:
			b.WriteRune(ch)
		}
	}
	s := strings.TrimSpace(reStripSuffixNo.ReplaceAllString(reStripPrefixNo.ReplaceAllString(norm.NFKC.String(b.String()), ""), ""))
	toks := reSortTokens.FindAllString(s, -1)
	if len(toks) == 0 {
		toks = []string{s}
	}
	out := make([]sortAtom, len(toks))
	for i, p := range toks {
		if reDigitsOnly.MatchString(p) {
			n, _ := strconv.Atoi(p)
			out[i] = sortAtom{isNum: true, num: n}
		} else if cn, ok := parseChineseNumber(p); ok {
			out[i] = sortAtom{isNum: true, num: cn}
		} else if rn, ok := romanSubIdx[strings.ToLower(p)]; ok {
			out[i] = sortAtom{isNum: true, num: rn}
		} else {
			out[i] = sortAtom{str: strings.ToLower(p)}
		}
	}
	return out
}

// ComparePaperQuestionNos compares two question numbers naturally (1 < 2 < 10 < 18(1) < 18(2) < 20).
func ComparePaperQuestionNos(a, b string) int {
	ka, kb := paperQuestionSortKey(a), paperQuestionSortKey(b)
	n := len(ka)
	if len(kb) > n {
		n = len(kb)
	}
	for i := 0; i < n; i++ {
		if i >= len(ka) {
			return -1
		}
		if i >= len(kb) {
			return 1
		}
		va, vb := ka[i], kb[i]
		if va.isNum && vb.isNum {
			if va.num != vb.num {
				if va.num < vb.num {
					return -1
				}
				return 1
			}
			continue
		}
		sa, sb := va.str, vb.str
		if va.isNum {
			sa = strconv.Itoa(va.num)
		}
		if vb.isNum {
			sb = strconv.Itoa(vb.num)
		}
		if sa != sb {
			if sa < sb {
				return -1
			}
			return 1
		}
	}
	return strings.Compare(a, b)
}

func parseSubTokenIndex(tok string) (int, bool, bool) {
	if reDigitsOnly.MatchString(tok) {
		n, _ := strconv.Atoi(tok)
		return n, n >= 1, n >= 1
	}
	rs := []rune(tok)
	if len(rs) == 1 {
		ch := rs[0]
		if ch >= 0x2460 && ch <= 0x2473 {
			return int(ch-0x2460) + 1, true, true
		}
		if ch >= 0x2160 && ch <= 0x216b {
			return int(ch-0x2160) + 1, true, false
		}
		if ch >= 0x2170 && ch <= 0x217b {
			return int(ch-0x2170) + 1, true, false
		}
	}
	low := strings.ToLower(tok)
	if rn, ok := romanSubIdx[low]; ok && (len(tok) > 1 || reRomanASCII.MatchString(tok) || low == "i") {
		return rn, true, false
	}
	if cn, ok := parseChineseNumber(tok); ok && cn >= 1 {
		return cn, true, false
	}
	return 0, false, false
}

func parseHierarchicalQuestionNo(rawNo string) parsedHierNo {
	trimmed := strings.TrimSpace(rawNo)
	stripped := strings.TrimSpace(reStripSuffixNo.ReplaceAllString(reStripPrefixNo.ReplaceAllString(normalizeWidthPreservingCircled(trimmed), ""), ""))
	base := stripped
	if base == "" {
		base = trimmed
	}
	var parentNo, rest string
	if m := reSectionQ.FindStringSubmatch(stripped); m != nil {
		sec := reNormSpaces.ReplaceAllString(m[1], "")
		if strings.TrimSpace(m[2]) == "" {
			return parsedHierNo{raw: trimmed, parentNo: sec, normParent: NormalizeQuestionNo(sec)}
		}
		parentNo, rest = sec, strings.TrimSpace(m[2])
	} else if m := reMainQ.FindStringSubmatch(stripped); m != nil {
		parentNo, rest = m[1], strings.TrimSpace(m[2])
	} else {
		return parsedHierNo{raw: trimmed, parentNo: base, normParent: NormalizeQuestionNo(base)}
	}
	var token, tail string
	if m := reBracketSub.FindStringSubmatch(rest); m != nil {
		token, tail = m[1], m[2]
	} else if m := reSepSub.FindStringSubmatch(rest); m != nil {
		token, tail = m[1], m[2]
	} else if m := reCircledSub.FindStringSubmatch(rest); m != nil {
		token, tail = m[1], m[2]
	} else if m := reLetterSub.FindStringSubmatch(rest); m != nil {
		token = m[1]
	}
	if token == "" {
		return parsedHierNo{raw: trimmed, parentNo: base, normParent: NormalizeQuestionNo(base)}
	}
	subIdx, hasIdx, normNum := parseSubTokenIndex(token)
	cleanTail := strings.TrimSpace(tail)
	head := "(" + token + ")"
	if normNum && hasIdx {
		head = fmt.Sprintf("(%d)", subIdx)
	}
	return parsedHierNo{
		raw:        trimmed,
		parentNo:   parentNo,
		normParent: NormalizeQuestionNo(parentNo),
		subLabel:   head + cleanTail,
		subIndex:   subIdx,
		hasSubIdx:  cleanTail == "" && hasIdx,
	}
}

func hasNaturalQuestionOrder(rawNo string) bool {
	s := strings.TrimLeft(normalizeWidthPreservingCircled(strings.TrimSpace(rawNo)), "第 \t\r\n(（【[")
	return reNaturalStart.MatchString(strings.TrimSpace(s))
}

func inferMergedQuestionNo(pickedNos, remainingNos []string) string {
	if len(pickedNos) == 0 {
		return "1"
	}
	fb := strings.TrimSpace(pickedNos[0])
	if fb == "" {
		fb = "1"
	}
	if len(pickedNos) < 2 {
		return fb
	}
	parsed := make([]parsedHierNo, len(pickedNos))
	for i, n := range pickedNos {
		parsed[i] = parseHierarchicalQuestionNo(n)
	}
	firstParent := parsed[0].normParent
	if firstParent == "" {
		return fb
	}
	for _, p := range parsed {
		if p.subLabel == "" || p.normParent != firstParent {
			return fb
		}
	}
	for _, rem := range remainingNos {
		pRem := parseHierarchicalQuestionNo(rem)
		bare := NormalizeQuestionNo(reStripSuffixNo.ReplaceAllString(reStripPrefixNo.ReplaceAllString(strings.TrimSpace(rem), ""), ""))
		if bare == firstParent || pRem.normParent == firstParent {
			return fb
		}
	}
	return parsed[0].parentNo
}

func uniqueNonEmptySorted(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

func parsePartScoreOverrideMap(raw []byte) map[string]float64 {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var m map[string]float64
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	return m
}
