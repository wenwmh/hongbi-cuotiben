package grader

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

var (
	reSolvedLeadingNum = regexp.MustCompile(`^(\d+)`)
	reSolvedContinued  = regexp.MustCompile(`^[（(【]?(?:接上页|续上页|上页续|接前页)[】）)]?[：:，,]?\s*`)
	reSolvedMultiSpace = regexp.MustCompile(`\s+`)
)

type solvedAnchorSlot struct {
	key              string
	baseKey          string
	cand             solvedCandidate
	reportedPages    []int
	hasExplicitPages bool
	lastWinIdx       int
}

type solveAnchorCollector struct {
	slots          []solvedAnchorSlot
	reserved       map[string]bool
	lastLeadingNum int
}

func newSolveAnchorCollector() *solveAnchorCollector {
	return &solveAnchorCollector{reserved: make(map[string]bool)}
}

func filterSolvedPagesToWindow(rawPages, winPages []int) ([]int, bool) {
	if len(winPages) == 0 {
		return nil, false
	}
	winSet := make(map[int]bool, len(winPages))
	for _, p := range winPages {
		if p > 0 {
			winSet[p] = true
		}
	}
	var filtered []int
	seen := make(map[int]bool, len(rawPages))
	for _, p := range rawPages {
		if winSet[p] && !seen[p] {
			seen[p] = true
			filtered = append(filtered, p)
		}
	}
	if len(filtered) > 0 {
		sort.Ints(filtered)
		return filtered, true
	}
	cp := unionSolvedPages(nil, winPages)
	return cp, false
}

func solvedPagesAdjacentOrOverlap(a, b []int) bool {
	for _, pa := range a {
		for _, pb := range b {
			diff := pa - pb
			if diff < 0 {
				diff = -diff
			}
			if diff <= 1 {
				return true
			}
		}
	}
	return false
}

func solvedPagesOverlap(a, b []int) bool {
	for _, pa := range a {
		for _, pb := range b {
			if pa == pb {
				return true
			}
		}
	}
	return false
}

func normSolvedStem(stem string) string {
	cleaned := reSolvedContinued.ReplaceAllString(strings.TrimSpace(stem), "")
	return reSolvedMultiSpace.ReplaceAllString(agent.NormalizeLatexForSearch(cleaned, nil), "")
}

func solvedStemsOverlap(a, b string) bool {
	na, nb := normSolvedStem(a), normSolvedStem(b)
	if na == "" || nb == "" {
		return false
	}
	if na == nb || strings.HasPrefix(na, nb) || strings.HasPrefix(nb, na) {
		return true
	}
	ra, rb := []rune(na), []rune(nb)
	shorter, longer := na, nb
	shortLen := len(ra)
	if len(ra) > len(rb) {
		shorter, longer = nb, na
		shortLen = len(rb)
	}
	if shortLen >= 6 && strings.Contains(longer, shorter) {
		return true
	}
	size := max(len(ra), len(rb))
	x, y := ra, rb
	for len(x) > 0 && len(y) > 0 && x[0] == y[0] {
		x, y = x[1:], y[1:]
	}
	for len(x) > 0 && len(y) > 0 && x[len(x)-1] == y[len(y)-1] {
		x, y = x[:len(x)-1], y[:len(y)-1]
	}
	return max(len(x), len(y))*5 <= size
}

func solvedStemsClearlyDifferent(a, b string) bool {
	na, nb := normSolvedStem(a), normSolvedStem(b)
	if len([]rune(na)) < 4 || len([]rune(nb)) < 4 {
		return false
	}
	return !solvedStemsOverlap(a, b)
}

func leadingSolvedQuestionNo(rawNo string) (int, bool) {
	norm := NormalizeQuestionNo(rawNo)
	m := reSolvedLeadingNum.FindStringSubmatch(norm)
	if len(m) < 2 {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func (c *solveAnchorCollector) allocateUniqueNo(rawNo string) (string, string) {
	baseKey := NormalizeQuestionNo(rawNo)
	if !c.reserved[baseKey] {
		c.reserved[baseKey] = true
		return rawNo, baseKey
	}
	trimmed := strings.TrimRight(strings.TrimSpace(rawNo), ".．、。")
	if trimmed == "" {
		trimmed = strings.TrimSpace(rawNo)
	}
	for seq := 2; ; seq++ {
		prefix := fmt.Sprintf("M%d-", seq)
		candNo := prefix + TruncateRunes(trimmed, max(1, 32-len([]rune(prefix))))
		candKey := NormalizeQuestionNo(candNo)
		if !c.reserved[candKey] {
			c.reserved[candKey] = true
			return candNo, candKey
		}
	}
}

func (c *solveAnchorCollector) findMergeTarget(
	winIdx int,
	baseKey string,
	cand solvedCandidate,
	repPages []int,
	winMatched map[int]bool,
	winResetActive bool,
	currNum int,
	hasNum bool,
	prevWinNum int,
) int {
	// Pass 1: strong stem overlap or explicit continuation on adjacent/overlapping pages.
	isCont := reSolvedContinued.MatchString(strings.TrimSpace(cand.StemLatex))
	for i := len(c.slots) - 1; i >= 0; i-- {
		sl := c.slots[i]
		if winMatched[i] || sl.baseKey != baseKey {
			continue
		}
		if !solvedPagesAdjacentOrOverlap(sl.reportedPages, repPages) {
			continue
		}
		if solvedStemsOverlap(sl.cand.StemLatex, cand.StemLatex) || isCont {
			return i
		}
	}
	// Pass 2: fallback when stems are empty/short and no module reset or kind/stem conflict occurred.
	if winResetActive {
		return -1
	}
	for i := len(c.slots) - 1; i >= 0; i-- {
		sl := c.slots[i]
		if winMatched[i] || sl.baseKey != baseKey {
			continue
		}
		if !solvedPagesAdjacentOrOverlap(sl.reportedPages, repPages) {
			continue
		}
		if solvedStemsClearlyDifferent(sl.cand.StemLatex, cand.StemLatex) {
			continue
		}
		if sl.cand.HasExplicitKind && cand.HasExplicitKind && sl.cand.Kind != cand.Kind {
			continue
		}
		if hasNum && prevWinNum == 0 && c.lastLeadingNum > 0 && currNum < c.lastLeadingNum {
			// Number regressed across a window boundary without stem corroboration:
			// allow merge ONLY on a strictly overlapping page from the immediately preceding window.
			if sl.lastWinIdx != winIdx-1 || !solvedPagesOverlap(sl.reportedPages, repPages) {
				continue
			}
		}
		return i
	}
	return -1
}

func windowWitnessQuestionNo(rawNo string, seen map[string]int) string {
	normNo := NormalizeQuestionNo(rawNo)
	seen[normNo]++
	if seen[normNo] >= 2 && normNo != "" {
		return fmt.Sprintf("M%d-%s", seen[normNo], normNo)
	}
	return rawNo
}

func (c *solveAnchorCollector) addWindow(
	winIdx int,
	winPages []int,
	rawQs []rawSolvedQuestion,
	winWitness *agent.MathWitnessSession,
) {
	rawNos := make([]string, len(rawQs))
	for i := range rawQs {
		rawNos[i] = rawQs[i].No
	}
	baseCount, knownMods := analyzeWindowQuestionNos(rawNos)
	winMatched := make(map[int]bool, len(rawQs))
	seenWinNo := make(map[string]int, len(rawQs))
	winResetActive := false
	prevWinNum := 0

	for _, rq := range rawQs {
		cand := normalizeSolvedCandidate(rq, winPages...)
		witnessNo := windowWitnessQuestionNo(cand.No, seenWinNo)
		isSingleBase := baseCount[baseQuestionNorm(cand.No)] == 1
		cand.WitnessVerified = isSolvedAnswerWitnessVerified(winWitness, cand.No, witnessNo, cand.AnswerLatex, isSingleBase, knownMods)
		repPages, hasExplicit := filterSolvedPagesToWindow(rq.EvidencePages, winPages)
		baseKey := NormalizeQuestionNo(cand.No)
		currNum, hasNum := leadingSolvedQuestionNo(cand.No)

		if hasNum && prevWinNum > 0 && currNum < prevWinNum {
			winResetActive = true
		}

		targetIdx := c.findMergeTarget(winIdx, baseKey, cand, repPages, winMatched, winResetActive, currNum, hasNum, prevWinNum)
		if targetIdx >= 0 {
			sl := &c.slots[targetIdx]
			merged := mergeSolvedQuestions(sl.cand, cand)
			merged.No = sl.cand.No
			sl.cand = merged
			sl.reportedPages = unionSolvedPages(sl.reportedPages, repPages)
			sl.hasExplicitPages = sl.hasExplicitPages || hasExplicit
			sl.lastWinIdx = winIdx
			winMatched[targetIdx] = true
		} else {
			assignedNo, assignedKey := c.allocateUniqueNo(cand.No)
			if assignedKey != baseKey {
				winResetActive = true
			}
			cand.No = assignedNo
			c.slots = append(c.slots, solvedAnchorSlot{
				key:              assignedKey,
				baseKey:          baseKey,
				cand:             cand,
				reportedPages:    repPages,
				hasExplicitPages: hasExplicit,
				lastWinIdx:       winIdx,
			})
			winMatched[len(c.slots)-1] = true
		}

		if hasNum {
			prevWinNum = currNum
			c.lastLeadingNum = currNum
		}
	}
}

func (c *solveAnchorCollector) candidatesSorted() []solvedCandidate {
	out := make([]solvedCandidate, len(c.slots))
	for i, sl := range c.slots {
		out[i] = sl.cand
	}
	sort.Slice(out, func(i, j int) bool { return CompareQuestionNos(out[i].No, out[j].No) < 0 })
	return out
}
