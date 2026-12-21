package papers

import (
	"fmt"
	"strings"
	"unicode"
)

func hasBalancedMathDelimiters(text string) bool {
	inInline, inDisplay := false, false
	parenD, brkD, braceD, envD := 0, 0, 0, 0
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if ch == '\\' {
			if m := reBeginEnv.FindString(text[i:]); m != "" {
				envD++
				i += len(m) - 1
				continue
			}
			if m := reEndEnv.FindString(text[i:]); m != "" {
				if envD > 0 {
					envD--
				}
				i += len(m) - 1
				continue
			}
			if i+1 < len(text) {
				switch text[i+1] {
				case '(':
					parenD++
				case ')':
					if parenD > 0 {
						parenD--
					}
				case '[':
					brkD++
				case ']':
					if brkD > 0 {
						brkD--
					}
				}
				i++
			}
			continue
		}
		if ch == '$' {
			if i+1 < len(text) && text[i+1] == '$' && !inInline {
				inDisplay = !inDisplay
				i++
			} else if !inDisplay {
				inInline = !inInline
			}
			continue
		}
		if ch == '{' {
			braceD++
		} else if ch == '}' && braceD > 0 {
			braceD--
		}
	}
	return !inInline && !inDisplay && parenD == 0 && brkD == 0 && braceD == 0 && envD == 0
}

var normPunctMap = map[rune]rune{'，': ',', '：': ':', '；': ';', '（': '(', '）': ')', '？': '?', '！': '!'}

func normMatchRune(r rune) rune {
	if mapped, ok := normPunctMap[r]; ok {
		return mapped
	}
	return r
}

func stripLeadingCopiedText(target, prior string) string {
	cp, ct := []rune(strings.TrimSpace(prior)), []rune(strings.TrimSpace(target))
	if len(cp) == 0 || len(ct) == 0 {
		return strings.TrimSpace(target)
	}
	ti, pi := 0, 0
	for pi < len(cp) && ti < len(ct) {
		if unicode.IsSpace(cp[pi]) && unicode.IsSpace(ct[ti]) {
			for pi < len(cp) && unicode.IsSpace(cp[pi]) {
				pi++
			}
			for ti < len(ct) && unicode.IsSpace(ct[ti]) {
				ti++
			}
			continue
		}
		if normMatchRune(cp[pi]) != normMatchRune(ct[ti]) {
			return strings.TrimSpace(target)
		}
		pi++
		ti++
	}
	if pi < len(cp) {
		return strings.TrimSpace(target)
	}
	rem := strings.TrimSpace(string(ct[ti:]))
	if rem == "" || !hasBalancedMathDelimiters(string(ct[:ti])) {
		return strings.TrimSpace(target)
	}
	return rem
}

// MergeQuestionStemsSmart deduplicates shared parent stems when merging sibling subquestions.
func MergeQuestionStemsSmart(items []struct{ No, StemLatex string }) string {
	type entry struct {
		no   string
		stem string
		rs   []rune
	}
	var cleaned []entry
	for _, it := range items {
		s := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(it.StemLatex, "\r\n", "\n"), "\r", "\n"))
		if s != "" {
			cleaned = append(cleaned, entry{no: it.No, stem: s, rs: []rune(s)})
		}
	}
	if len(cleaned) == 0 {
		return ""
	}
	if len(cleaned) == 1 {
		return cleaned[0].stem
	}
	compactFirst := reNormSpaces.ReplaceAllString(cleaned[0].stem, " ")
	allEq := true
	for _, c := range cleaned[1:] {
		if reNormSpaces.ReplaceAllString(c.stem, " ") != compactFirst {
			allEq = false
			break
		}
	}
	if allEq {
		return cleaned[0].stem
	}
	parsedNos := make([]parsedHierNo, len(cleaned))
	for i, c := range cleaned {
		parsedNos[i] = parseHierarchicalQuestionNo(c.no)
	}
	areSiblings := parsedNos[0].normParent != ""
	for _, p := range parsedNos {
		if p.subLabel == "" || p.normParent != parsedNos[0].normParent {
			areSiblings = false
			break
		}
	}

	// Find longest common prefix cut at sentence/newline/submarker boundary
	k := len(cleaned)
	pos := make([]int, k)
	type cand struct {
		pos  []int
		kind string
	}
	var cands []cand
	inBounds := func() bool {
		for i := 0; i < k; i++ {
			if pos[i] >= len(cleaned[i].rs) {
				return false
			}
		}
		return true
	}
	for inBounds() {
		if pos[0] > 0 {
			pre := string(cleaned[0].rs[:pos[0]])
			slice := string(cleaned[0].rs[pos[0]:])
			if m := reLeadingFirstSub.FindString(slice); m != "" {
				after := strings.TrimSpace(slice[len(m):])
				if after != "" && !reFirstSubBadSuf.MatchString(after) && !reFirstSubBadPre.MatchString(pre) &&
					(strings.HasSuffix(strings.TrimRight(pre, " \t"), "\n") || strings.ContainsRune("。；：？！;:?!", cleaned[0].rs[pos[0]-1])) &&
					hasBalancedMathDelimiters(pre) {
					cp := append([]int(nil), pos...)
					cands = append(cands, cand{pos: cp, kind: "submarker"})
					break
				}
			}
		}
		allSpace := true
		for i := 0; i < k; i++ {
			if !unicode.IsSpace(cleaned[i].rs[pos[i]]) {
				allSpace = false
				break
			}
		}
		if allSpace {
			allNL := true
			for i := 0; i < k; i++ {
				sawNL := false
				for pos[i] < len(cleaned[i].rs) && unicode.IsSpace(cleaned[i].rs[pos[i]]) {
					if cleaned[i].rs[pos[i]] == '\n' {
						sawNL = true
					}
					pos[i]++
				}
				if !sawNL {
					allNL = false
				}
			}
			if inBounds() && hasBalancedMathDelimiters(string(cleaned[0].rs[:pos[0]])) {
				if allNL {
					cands = append(cands, cand{pos: append([]int(nil), pos...), kind: "newline"})
				} else {
					allSub := true
					for i := 0; i < k; i++ {
						if !reLeadingSubMark.MatchString(strings.TrimSpace(string(cleaned[i].rs[pos[i]:]))) {
							allSub = false
							break
						}
					}
					if allSub {
						cands = append(cands, cand{pos: append([]int(nil), pos...), kind: "submarker"})
					}
				}
			}
			continue
		}
		c0 := normMatchRune(cleaned[0].rs[pos[0]])
		same := true
		for i := 1; i < k; i++ {
			if normMatchRune(cleaned[i].rs[pos[i]]) != c0 {
				same = false
				break
			}
		}
		if !same {
			break
		}
		rawCh := cleaned[0].rs[pos[0]]
		isSent := strings.ContainsRune("。；：？！;:?!", rawCh)
		for i := 0; i < k; i++ {
			pos[i]++
		}
		if isSent {
			after := make([]int, k)
			allIn := true
			for i := 0; i < k; i++ {
				cur := pos[i]
				for cur < len(cleaned[i].rs) && unicode.IsSpace(cleaned[i].rs[cur]) {
					cur++
				}
				after[i] = cur
				if cur >= len(cleaned[i].rs) {
					allIn = false
				}
			}
			if allIn && hasBalancedMathDelimiters(string(cleaned[0].rs[:after[0]])) {
				cands = append(cands, cand{pos: after, kind: "punct"})
			}
		}
	}

	var chosen *cand
	for i := len(cands) - 1; i >= 0; i-- {
		pref := strings.TrimSpace(string(cleaned[0].rs[:cands[i].pos[0]]))
		compactLen := len([]rune(reNormSpaces.ReplaceAllString(pref, "")))
		if pref == "" {
			continue
		}
		if areSiblings {
			if compactLen >= 5 {
				chosen = &cands[i]
				break
			}
		} else if compactLen >= 16 && cands[i].kind == "newline" {
			chosen = &cands[i]
			break
		}
	}

	var shared string
	tails := make([]string, k)
	if chosen != nil {
		shared = strings.TrimSpace(string(cleaned[0].rs[:chosen.pos[0]]))
		for i := 0; i < k; i++ {
			tails[i] = strings.TrimSpace(string(cleaned[i].rs[chosen.pos[i]:]))
		}
	} else {
		for i := 0; i < k; i++ {
			tails[i] = cleaned[i].stem
		}
	}
	if shared != "" || areSiblings {
		orig := append([]string(nil), tails...)
		for i := 1; i < k; i++ {
			for j := 0; j < i; j++ {
				next := stripLeadingCopiedText(tails[i], orig[j])
				if next == tails[i] && tails[j] != orig[j] {
					next = stripLeadingCopiedText(tails[i], tails[j])
				}
				tails[i] = next
			}
		}
		out := make([]string, 0, k+1)
		if shared != "" {
			out = append(out, shared)
		}
		for i, t := range tails {
			t = strings.TrimSpace(t)
			if t == "" {
				continue
			}
			if reLeadingSubMark.MatchString(t) {
				out = append(out, t)
			} else {
				num := i + 1
				if parsedNos[i].hasSubIdx {
					num = parsedNos[i].subIndex
				}
				out = append(out, fmt.Sprintf("（%d）%s", num, t))
			}
		}
		return strings.Join(out, "\n")
	}
	return strings.Join(tails, "\n\n")
}

// MergeSubquestionBlocksSmart merges answers or analyses for merged subquestions.
func MergeSubquestionBlocksSmart(items []struct{ No, Text string }, sep string) string {
	type entry struct {
		idx    int
		parsed parsedHierNo
		text   string
	}
	var entries []entry
	allSub := len(items) >= 2
	for i, it := range items {
		p := parseHierarchicalQuestionNo(it.No)
		if p.subLabel == "" {
			allSub = false
		}
		t := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(it.Text, "\r\n", "\n"), "\r", "\n"))
		if t != "" {
			entries = append(entries, entry{idx: i, parsed: p, text: t})
		}
	}
	if len(entries) == 0 {
		return ""
	}
	if !allSub {
		parts := make([]string, len(entries))
		for i, e := range entries {
			parts[i] = e.text
		}
		return strings.Join(parts, sep)
	}
	out := make([]string, len(entries))
	for i, e := range entries {
		num := e.idx + 1
		if e.parsed.hasSubIdx {
			num = e.parsed.subIndex
		}
		if hasMatchingSubMarker(e.text, num, e.parsed) {
			out[i] = e.text
		} else {
			out[i] = fmt.Sprintf("（%d）%s", num, e.text)
		}
	}
	return strings.Join(out, sep)
}

func hasMatchingSubMarker(text string, expectedNum int, p parsedHierNo) bool {
	trimmed := strings.TrimLeftFunc(text, unicode.IsSpace)
	if trimmed == "" || rePlainNumList.MatchString(trimmed) {
		return false
	}
	var tok string
	if m := reBracketSub.FindStringSubmatch(trimmed); m != nil {
		tok = m[1]
	} else if m := reCircledSub.FindStringSubmatch(trimmed); m != nil {
		tok = m[1]
	} else if m := reAskMarker.FindStringSubmatch(trimmed); m != nil {
		tok = m[1]
	} else if m := reNumSepMarker.FindStringSubmatch(trimmed); m != nil {
		tok = m[1]
	}
	if tok == "" {
		return false
	}
	if idx, ok, _ := parseSubTokenIndex(tok); ok {
		return idx == expectedNum
	}
	if len(tok) == 1 && ((tok[0] >= 'a' && tok[0] <= 'z') || (tok[0] >= 'A' && tok[0] <= 'Z')) {
		low := strings.ToLower(tok)
		if strings.ToLower(p.subLabel) == "("+low+")" {
			return true
		}
		return int(low[0]-'a'+1) == expectedNum
	}
	return false
}
