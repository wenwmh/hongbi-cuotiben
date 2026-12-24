package extract

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

// ValidateExtractedWindowPages enforces the page/figure_page ironclad rule during submit_result.
func ValidateExtractedWindowPages(qs []ExtractedQuestionRow, allowed map[int]struct{}) error {
	allowedList := make([]int, 0, len(allowed))
	for p := range allowed {
		allowedList = append(allowedList, p)
	}
	sort.Ints(allowedList)
	allowedStrs := make([]string, len(allowedList))
	for i, p := range allowedList {
		allowedStrs[i] = strconv.Itoa(p)
	}
	allowedText := "[" + strings.Join(allowedStrs, ", ") + "]"
	multiPage := len(allowed) > 1
	var errs []string

	for _, q := range qs {
		label := "某题"
		if strings.TrimSpace(q.No) != "" {
			label = "第 " + q.No + " 题"
		}
		if q.StemPage != nil {
			if _, ok := allowed[*q.StemPage]; !ok {
				errs = append(errs, fmt.Sprintf("%s 的题干页码 page=%d 不在当前窗口允许页码 %s 内", label, *q.StemPage, allowedText))
			}
		}
		if q.FigurePage != nil {
			if _, ok := allowed[*q.FigurePage]; !ok {
				errs = append(errs, fmt.Sprintf("%s 的配图页码 figure_page=%d 不在当前窗口允许页码 %s 内", label, *q.FigurePage, allowedText))
			}
		}
		if q.FigureBBox != nil && multiPage && q.FigurePage == nil && q.StemPage == nil {
			errs = append(errs, fmt.Sprintf("%s 提供了 figure_bbox，但在多页窗口中必须明确填写配图所在的系统页码 figure_page", label))
		}
		for _, opt := range q.OptionFigures {
			if opt.FigurePage != nil {
				if _, ok := allowed[*opt.FigurePage]; !ok {
					errs = append(errs, fmt.Sprintf("%s选项 %s 的 figure_page=%d 不在当前窗口允许页码 %s 内", label, opt.OptionKey, *opt.FigurePage, allowedText))
				}
			}
		}
		for _, pf := range q.PartFigures {
			if pf.FigurePage != nil {
				if _, ok := allowed[*pf.FigurePage]; !ok {
					errs = append(errs, fmt.Sprintf("%s%s 的 figure_page=%d 不在当前窗口允许页码 %s 内", label, pf.PartNo, *pf.FigurePage, allowedText))
				}
			}
		}
		if len(errs) >= 8 {
			break
		}
	}
	if len(errs) > 0 {
		return errors.New("页码校验失败，请核对每张图像的绝对系统页码后重新提交：\n- " + strings.Join(errs, "\n- "))
	}
	return nil
}

// IsDegenerateFigureBBox matches packages/pi-grader/src/paperSpatial.ts isDegenerateFigureBbox.
func IsDegenerateFigureBBox(b [4]float64) bool {
	w := b[2] - b[0]
	h := b[3] - b[1]
	if w < 25 || h < 25 || w*h < 1500 {
		return true
	}
	return w > 960 && h > 940
}

// AuditExtractedQuestionsSpatial runs cross-page monotonicity, sticky-Page-1, and same-page
// cross-question overlap checks (setting page_mismatch_warning or overlap_warning).
func AuditExtractedQuestionsSpatial(questions []ExtractedQuestionRow, totalPages int) []ExtractedQuestionRow {
	if len(questions) == 0 {
		return questions
	}
	out := make([]ExtractedQuestionRow, len(questions))
	copy(out, questions)
	for i := range out {
		if out[i].FigureVerificationStatus == "" {
			out[i].FigureVerificationStatus = "unverified"
		}
		if len(out[i].OptionFigures) > 0 {
			out[i].OptionFigures = append([]ExtractedOptionFigureMeta(nil), out[i].OptionFigures...)
			for j := range out[i].OptionFigures {
				if out[i].OptionFigures[j].VerificationStatus == "" {
					out[i].OptionFigures[j].VerificationStatus = "unverified"
				}
			}
		}
		if len(out[i].PartFigures) > 0 {
			out[i].PartFigures = append([]ExtractedPartFigureMeta(nil), out[i].PartFigures...)
			for j := range out[i].PartFigures {
				if out[i].PartFigures[j].VerificationStatus == "" {
					out[i].PartFigures[j].VerificationStatus = "unverified"
				}
			}
		}
	}

	if totalPages > 1 {
		maxTrustedPage := func(idx int, ignoreWarn bool) int {
			best := 0
			q := out[idx]
			if q.StemPage != nil {
				best = max(best, *q.StemPage)
			}
			if q.FigurePage != nil && (!ignoreWarn || q.FigureVerificationStatus != "page_mismatch_warning") {
				best = max(best, *q.FigurePage)
			}
			for _, pf := range q.PartFigures {
				if pf.FigurePage != nil && (!ignoreWarn || pf.VerificationStatus != "page_mismatch_warning") {
					best = max(best, *pf.FigurePage)
				}
			}
			for _, opt := range q.OptionFigures {
				if opt.FigurePage != nil && (!ignoreWarn || opt.VerificationStatus != "page_mismatch_warning") {
					best = max(best, *opt.FigurePage)
				}
			}
			return best
		}

		auditPage := func(qIdx, figPage int, stemPage *int, label string) (string, string) {
			if stemPage != nil && figPage < *stemPage {
				return "page_mismatch_warning", fmt.Sprintf("%s题干在第 %d 页，但配图页码标为第 %d 页，疑似页码错标", label, *stemPage, figPage)
			}
			earlierAdv, maxEarlier := 0, 1
			for j := 0; j < qIdx; j++ {
				if pb := maxTrustedPage(j, true); pb > figPage {
					earlierAdv++
					if pb > maxEarlier {
						maxEarlier = pb
					}
				}
			}
			laterAdv := 0
			for k := qIdx + 1; k < len(out); k++ {
				if maxTrustedPage(k, false) > figPage {
					laterAdv++
				}
			}
			if (earlierAdv >= 2 || (earlierAdv >= 1 && laterAdv >= 1)) && maxEarlier > figPage {
				return "page_mismatch_warning", fmt.Sprintf("前序题目已进入第 %d 页，%s配图仍标为第 %d 页，疑似错页粘滞", maxEarlier, label, figPage)
			}
			return "", ""
		}

		for i := range out {
			q := &out[i]
			if q.FigureBBox != nil && q.FigurePage != nil {
				if st, note := auditPage(i, *q.FigurePage, q.StemPage, "第 "+q.No+" 题"); st != "" {
					q.FigureVerificationStatus, q.FigureVerificationNote = st, note
				}
			}
			for j := range q.PartFigures {
				pf := &q.PartFigures[j]
				if pf.FigureBBox != nil && pf.FigurePage != nil {
					if st, note := auditPage(i, *pf.FigurePage, q.StemPage, "第 "+q.No+" 题"+pf.PartNo); st != "" {
						pf.VerificationStatus, pf.VerificationNote = st, note
					}
				}
			}
			for j := range q.OptionFigures {
				of := &q.OptionFigures[j]
				if of.FigureBBox != nil && of.FigurePage != nil {
					if st, note := auditPage(i, *of.FigurePage, q.StemPage, "第 "+q.No+" 题选项 "+of.OptionKey); st != "" {
						of.VerificationStatus, of.VerificationNote = st, note
					}
				}
			}
		}
	}

	type boxRef struct {
		qIdx  int
		no    string
		page  int
		bbox  [4]float64
		apply func(status, note string)
	}
	statusRank := func(s string) int {
		switch s {
		case "page_mismatch_warning":
			return 3
		case "overlap_warning":
			return 2
		default:
			return 1
		}
	}
	byPage := make(map[int][]boxRef)
	for i := range out {
		q := &out[i]
		if q.FigureBBox != nil && q.FigurePage != nil {
			qi := q
			byPage[*q.FigurePage] = append(byPage[*q.FigurePage], boxRef{
				qIdx: i, no: q.No, page: *q.FigurePage, bbox: *q.FigureBBox,
				apply: func(st, note string) {
					if statusRank(st) > statusRank(qi.FigureVerificationStatus) {
						qi.FigureVerificationStatus, qi.FigureVerificationNote = st, note
					}
				},
			})
		}
	}
	for pageNum, refs := range byPage {
		for a := 0; a < len(refs); a++ {
			for b := a + 1; b < len(refs); b++ {
				ra, rb := refs[a], refs[b]
				if ra.qIdx == rb.qIdx {
					continue
				}
				iou := figures.ComputeBBoxIoU(ra.bbox, rb.bbox)
				minRatio := bboxMinOverlapRatio(ra.bbox, rb.bbox)
				if iou < 0.2 && minRatio < 0.35 {
					continue
				}
				earlier, later := ra, rb
				if ra.qIdx > rb.qIdx {
					earlier, later = rb, ra
				}
				laterQ := out[later.qIdx]
				hasEarlierP2 := totalPages > 1 && pageNum == 1 && (laterQ.StemPage != nil && *laterQ.StemPage >= 2)
				if hasEarlierP2 {
					later.apply("page_mismatch_warning", fmt.Sprintf("第 %s 题配图框与第 1 页第 %s 题配图区域高度重叠，疑似错标为第 1 页", later.no, earlier.no))
				} else {
					earlier.apply("overlap_warning", fmt.Sprintf("与第 %d 页第 %s 题配图区域高度重叠，请核对原卷裁切范围", pageNum, later.no))
					later.apply("overlap_warning", fmt.Sprintf("与第 %d 页第 %s 题配图区域高度重叠，请核对原卷裁切范围", pageNum, earlier.no))
				}
			}
		}
	}
	return out
}

func bboxMinOverlapRatio(a, b [4]float64) float64 {
	iw := math.Max(0, math.Min(a[2], b[2])-math.Max(a[0], b[0]))
	ih := math.Max(0, math.Min(a[3], b[3])-math.Max(a[1], b[1]))
	inter := iw * ih
	if inter <= 0 {
		return 0
	}
	areaA := math.Max(0, a[2]-a[0]) * math.Max(0, a[3]-a[1])
	areaB := math.Max(0, b[2]-b[0]) * math.Max(0, b[3]-b[1])
	minA := math.Min(areaA, areaB)
	if minA <= 0 {
		return 0
	}
	return inter / minA
}
