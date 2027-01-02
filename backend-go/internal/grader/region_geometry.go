package grader

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

type RegionAuditCode string

const (
	AuditOverlapSamePage          RegionAuditCode = "overlap_same_page"
	AuditOrderInversionSameColumn RegionAuditCode = "order_inversion_same_column"
	AuditTinyFragment             RegionAuditCode = "tiny_fragment"
	AuditFallbackCrowded          RegionAuditCode = "fallback_crowded"
	AuditCrossPageJump            RegionAuditCode = "cross_page_jump"
)

type RegionAuditFinding struct {
	Code               RegionAuditCode
	Message            string
	RelatedQuestionNos []string
}

// RegionAuditRow represents a single question slot passed into spatial guardrail auditing.
// SlotKey uniquely identifies the slot (falling back to NormalizeQuestionNo(QuestionNo) when empty),
// while QuestionNo preserves the human-readable number for warning messages and sequence checks.
type RegionAuditRow struct {
	SlotKey       string
	QuestionNo    string
	Page          int
	Pages         []int
	AnchorY       *float64
	AnswerRegions []AnswerRegion
}

type FallbackNeighborBounds struct {
	TopY    float64
	BottomY *float64
}

// SynthesizeClampedAnchorRegion mirrors packages/pi-grader/src/regionGuardrails.ts.
func SynthesizeClampedAnchorRegion(page int, anchorY float64, isCompactObjective bool, neighbors []FallbackNeighborBounds) AnswerRegion {
	safeAnchor := 500.0
	if !math.IsNaN(anchorY) && !math.IsInf(anchorY, 0) {
		safeAnchor = math.Max(0, math.Min(1000, anchorY))
	}
	halfSpan := 52.0
	if isCompactObjective {
		halfSpan = 36.0
	}
	const minHeight, hardMinHeight = 24.0, 16.0
	y1 := math.Max(0, math.Round(safeAnchor-halfSpan))
	y2 := math.Min(1000, math.Round(safeAnchor+halfSpan))
	if y2-y1 < minHeight {
		switch {
		case y1 == 0:
			y2 = math.Min(1000, minHeight)
		case y2 == 1000:
			y1 = math.Max(0, 1000-minHeight)
		default:
			y2 = math.Min(1000, y1+minHeight)
		}
	}
	nearestLowerTop := math.Inf(1)
	for _, nb := range neighbors {
		if !math.IsNaN(nb.TopY) && !math.IsInf(nb.TopY, 0) && nb.TopY > safeAnchor+2 && nb.TopY < nearestLowerTop {
			nearestLowerTop = nb.TopY
		}
	}
	if !math.IsInf(nearestLowerTop, 1) {
		gap := 2.0
		if nearestLowerTop-safeAnchor >= 10 {
			gap = 4.0
		}
		maxAllowedY2 := math.Max(hardMinHeight, math.Round(nearestLowerTop-gap))
		if y2 > maxAllowedY2 {
			y2 = maxAllowedY2
			if y2-y1 < minHeight {
				y1 = math.Max(0, math.Min(y1, y2-minHeight))
			}
		}
	}
	nearestUpperBottom := math.Inf(-1)
	for _, nb := range neighbors {
		if nb.BottomY != nil && !math.IsNaN(*nb.BottomY) && !math.IsInf(*nb.BottomY, 0) && *nb.BottomY < safeAnchor-2 && *nb.BottomY > nearestUpperBottom {
			nearestUpperBottom = *nb.BottomY
		}
	}
	if !math.IsInf(nearestUpperBottom, -1) {
		gap := 2.0
		if safeAnchor-nearestUpperBottom >= 10 {
			gap = 4.0
		}
		minSuggestedY1 := math.Round(nearestUpperBottom + gap)
		if minSuggestedY1 > y1 && y2-minSuggestedY1 >= hardMinHeight {
			y1 = minSuggestedY1
		}
	}
	y1 = math.Max(0, math.Min(1000-hardMinHeight, math.Round(y1)))
	y2 = math.Min(1000, math.Max(y1+hardMinHeight, math.Round(y2)))
	if y2 > 1000 {
		y2 = 1000
		y1 = math.Max(0, y2-hardMinHeight)
	}
	return AnswerRegion{Page: page, BBox: [4]float64{40, y1, 960, y2}, Kind: "work", Source: "anchor_fallback"}
}

func bboxWidth(b [4]float64) float64   { return math.Max(0, b[2]-b[0]) }
func bboxHeight(b [4]float64) float64  { return math.Max(0, b[3]-b[1]) }
func bboxArea(b [4]float64) float64    { return bboxWidth(b) * bboxHeight(b) }
func bboxCenterY(b [4]float64) float64 { return (b[1] + b[3]) / 2 }
func bboxCenterX(b [4]float64) float64 { return (b[0] + b[2]) / 2 }

func IsTwoColumnPageLayout(boxes [][4]float64) bool {
	hasLeft, hasRight := false, false
	for _, b := range boxes {
		w, cx := bboxWidth(b), bboxCenterX(b)
		if w < 550 && cx < 450 {
			hasLeft = true
		}
		if w < 550 && cx > 550 {
			hasRight = true
		}
		if hasLeft && hasRight {
			return true
		}
	}
	return false
}

func ComputeBboxOverlapMetrics(a, b [4]float64) (iou, containment, interArea float64) {
	interW := math.Max(0, math.Min(a[2], b[2])-math.Max(a[0], b[0]))
	interH := math.Max(0, math.Min(a[3], b[3])-math.Max(a[1], b[1]))
	interArea = interW * interH
	if interArea <= 0 {
		return 0, 0, 0
	}
	areaA, areaB := bboxArea(a), bboxArea(b)
	unionArea := areaA + areaB - interArea
	minArea := math.Min(areaA, areaB)
	if unionArea > 0 {
		iou = interArea / unionArea
	}
	if minArea > 0 {
		containment = interArea / minArea
	}
	return iou, containment, interArea
}

func AreRegionsInSameColumn(a, b [4]float64) bool {
	wA, wB := bboxWidth(a), bboxWidth(b)
	if wA >= 550 && wB >= 550 {
		return true
	}
	cxA, cxB := bboxCenterX(a), bboxCenterX(b)
	if wA < 550 && wB < 550 && ((cxA < 450 && cxB > 550) || (cxB < 450 && cxA > 550)) {
		return false
	}
	xOverlap := math.Max(0, math.Min(a[2], b[2])-math.Max(a[0], b[0]))
	if xOverlap <= 0 {
		return false
	}
	xUnion := math.Max(a[2], b[2]) - math.Min(a[0], b[0])
	if xUnion > 0 && xOverlap/xUnion >= 0.3 {
		return true
	}
	minW := math.Min(wA, wB)
	return minW > 0 && xOverlap/minW >= 0.5 && math.Abs(cxA-cxB) <= 220
}

func isTinyFragmentBbox(b [4]float64) bool {
	w, h := bboxWidth(b), bboxHeight(b)
	return w < 45 || h < 18 || w*h < 1600
}

func unionBboxes(boxes [][4]float64) [4]float64 {
	out := boxes[0]
	for _, b := range boxes[1:] {
		out[0] = math.Min(out[0], b[0])
		out[1] = math.Min(out[1], b[1])
		out[2] = math.Max(out[2], b[2])
		out[3] = math.Max(out[3], b[3])
	}
	return out
}

type columnCluster struct {
	bbox        [4]float64
	allFallback bool
}

func buildColumnClusters(regs []AnswerRegion) []columnCluster {
	type grp struct {
		boxes       [][4]float64
		allFallback bool
	}
	var groups []*grp
	for _, reg := range regs {
		isFB := reg.Source == "anchor_fallback"
		var matched *grp
		for _, g := range groups {
			rep := unionBboxes(g.boxes)
			if isFB != g.allFallback && (bboxWidth(rep) < 550 || bboxWidth(reg.BBox) < 550) {
				continue
			}
			if AreRegionsInSameColumn(rep, reg.BBox) {
				matched = g
				break
			}
		}
		if matched != nil {
			matched.boxes = append(matched.boxes, reg.BBox)
			matched.allFallback = matched.allFallback && isFB
		} else {
			groups = append(groups, &grp{boxes: [][4]float64{reg.BBox}, allFallback: isFB})
		}
	}
	out := make([]columnCluster, len(groups))
	for i, g := range groups {
		out[i] = columnCluster{bbox: unionBboxes(g.boxes), allFallback: g.allFallback}
	}
	return out
}

type parsedHierQNo struct {
	ParentNo     string
	NormParentNo string
	SubLabel     string
}

var (
	reHierSection  = regexp.MustCompile(`^([零〇一二三四五六七八九十百]+\s*、\s*\d+)\s*(.*)$`)
	reHierMain     = regexp.MustCompile(`^((?:[Mm]\d+-)?(?:\d+|[零〇一二三四五六七八九十百]+))\s*(.+)$`)
	reHierBracket  = regexp.MustCompile(`^[（(\[【]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z]|[零〇一二三四五六七八九十百]+)\s*[)）\]】](.*)$`)
	reHierSep      = regexp.MustCompile(`^[-._、/]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z])(.*)$`)
	reHierCircled  = regexp.MustCompile(`^([①-⑳])(.*)$`)
	reHierLetter   = regexp.MustCompile(`^([a-fA-F])$`)
	reSecDigits    = regexp.MustCompile(`^((?:[Mm]\d+-)|(?:[零〇一二三四五六七八九十百]+、))?(\d+)$`)
	reSimpleCN     = regexp.MustCompile(`^[零〇一二三四五六七八九十百]+$`)
	simpleCNDigits = map[rune]int{'零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
)

func ParseHierarchicalQuestionNo(rawNo string) parsedHierQNo {
	trimmed := strings.TrimSpace(rawNo)
	stripped := strings.TrimSpace(reStripQSuffix.ReplaceAllString(reStripQPrefix.ReplaceAllString(trimmed, ""), ""))
	if stripped == "" {
		stripped = trimmed
	}
	var parentNo, rest string
	if m := reHierSection.FindStringSubmatch(stripped); m != nil {
		sec := reNormQSpace.ReplaceAllString(m[1], "")
		if strings.TrimSpace(m[2]) == "" {
			return parsedHierQNo{ParentNo: sec, NormParentNo: NormalizeQuestionNo(sec)}
		}
		parentNo, rest = sec, strings.TrimSpace(m[2])
	} else if m := reHierMain.FindStringSubmatch(stripped); m != nil {
		parentNo, rest = m[1], strings.TrimSpace(m[2])
	} else {
		return parsedHierQNo{ParentNo: stripped, NormParentNo: NormalizeQuestionNo(stripped)}
	}
	var token, tail string
	switch {
	case reHierBracket.MatchString(rest):
		m := reHierBracket.FindStringSubmatch(rest)
		token, tail = m[1], m[2]
	case reHierSep.MatchString(rest):
		m := reHierSep.FindStringSubmatch(rest)
		token, tail = m[1], m[2]
	case reHierCircled.MatchString(rest):
		m := reHierCircled.FindStringSubmatch(rest)
		token, tail = m[1], m[2]
	case reHierLetter.MatchString(rest):
		m := reHierLetter.FindStringSubmatch(rest)
		token = m[1]
	}
	if token == "" {
		return parsedHierQNo{ParentNo: stripped, NormParentNo: NormalizeQuestionNo(stripped)}
	}
	head := "(" + token + ")"
	if n, err := strconv.Atoi(token); err == nil && n >= 1 {
		head = fmt.Sprintf("(%d)", n)
	}
	return parsedHierQNo{ParentNo: parentNo, NormParentNo: NormalizeQuestionNo(parentNo), SubLabel: head + strings.TrimSpace(tail)}
}

type parsedSectionSeq struct {
	section   string
	mainNum   int
	parentKey string
}

func parseSimpleCN(raw string) (int, bool) {
	if !reSimpleCN.MatchString(raw) {
		return 0, false
	}
	if raw == "十" {
		return 10, true
	}
	total, cur := 0, 0
	for _, ch := range raw {
		switch ch {
		case '百':
			if cur == 0 {
				cur = 1
			}
			total += cur * 100
			cur = 0
		case '十':
			if cur == 0 {
				cur = 1
			}
			total += cur * 10
			cur = 0
		default:
			d, ok := simpleCNDigits[ch]
			if !ok {
				return 0, false
			}
			cur = d
		}
	}
	res := total + cur
	return res, res >= 1
}

func parseNumericSequenceInfo(qNo string) *parsedSectionSeq {
	parsed := ParseHierarchicalQuestionNo(qNo)
	parent := strings.TrimSpace(strings.TrimRight(strings.TrimSpace(parsed.ParentNo), ".．、:："))
	if parent == "" {
		return nil
	}
	if m := reSecDigits.FindStringSubmatch(parent); m != nil {
		n, err := strconv.Atoi(m[2])
		if err != nil || n <= 0 {
			return nil
		}
		return &parsedSectionSeq{section: strings.ToLower(m[1]), mainNum: n, parentKey: NormalizeQuestionNo(parent)}
	}
	if cn, ok := parseSimpleCN(parent); ok {
		return &parsedSectionSeq{section: "__cn__", mainNum: cn, parentKey: NormalizeQuestionNo(parent)}
	}
	return nil
}
