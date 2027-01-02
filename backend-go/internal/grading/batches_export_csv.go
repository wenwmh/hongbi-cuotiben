package grading

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

var (
	reCSVFormulaPrefix = regexp.MustCompile(`^[\s\x00-\x1f]*[=+@-]`)
	reCSVLeadingBreak  = regexp.MustCompile(`^[\t\r\n]`)
	reZipDotRun        = regexp.MustCompile(`\.\.+`)
	reZipBadChars      = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]+`)
	reZipSpaces        = regexp.MustCompile(`\s+`)
)

func csvEscapeCell(val any) string {
	switch v := val.(type) {
	case nil:
		return `""`
	case string:
		s := v
		if reCSVFormulaPrefix.MatchString(s) || reCSVLeadingBreak.MatchString(s) {
			s = "'" + s
		}
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	case *float64:
		if v == nil {
			return `""`
		}
		return `"` + strconv.FormatFloat(*v, 'f', -1, 64) + `"`
	case float64:
		return `"` + strconv.FormatFloat(v, 'f', -1, 64) + `"`
	case int:
		return `"` + strconv.Itoa(v) + `"`
	case int32:
		return `"` + strconv.Itoa(int(v)) + `"`
	default:
		s := fmt.Sprint(v)
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
}

func buildCSV(rows [][]any) string {
	var b strings.Builder
	b.WriteString("\uFEFF")
	for _, row := range rows {
		for i, cell := range row {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(csvEscapeCell(cell))
		}
		b.WriteString("\r\n")
	}
	return b.String()
}

func sanitizeZipEntrySegment(raw, fallback string) string {
	cleaned := strings.ToValidUTF8(raw, "\uFFFD")
	cleaned = reZipDotRun.ReplaceAllString(cleaned, "_")
	cleaned = reZipBadChars.ReplaceAllString(cleaned, "_")
	cleaned = reZipSpaces.ReplaceAllString(cleaned, " ")
	cleaned = strings.TrimSpace(cleaned)
	cleaned = strings.Trim(cleaned, "._ ")
	if cleaned == "" {
		return fallback
	}
	return safeTruncateCodePoints(cleaned, 60)
}

func allocateZipName(used map[string]bool, base, ext string) string {
	cand := base + ext
	if !used[cand] {
		used[cand] = true
		return cand
	}
	for seq := 2; ; seq++ {
		cand = fmt.Sprintf("%s_%d%s", base, seq, ext)
		if !used[cand] {
			used[cand] = true
			return cand
		}
	}
}

func isSettledGradingResult(qr sqlcgen.QuestionResult, held map[string]bool) bool {
	if (qr.Status != "" && qr.Status != "ok") || qr.Verdict == "review" || held[qr.ID] {
		return false
	}
	if !isNullJSON(qr.Recheck) {
		var review struct {
			Status string `json:"status"`
		}
		if json.Unmarshal(qr.Recheck, &review) != nil || review.Status == "pending" {
			return false
		}
	}
	if qr.MaxScore > 0 && qr.Score == nil {
		return false
	}
	switch qr.Verdict {
	case "correct", "partial", "wrong", "blank":
		return true
	default:
		return false
	}
}

func csvGrade(qr sqlcgen.QuestionResult) any {
	return csvGradeWithHold(qr, nil)
}

func csvGradeWithHold(qr sqlcgen.QuestionResult, held map[string]bool) any {
	if !isSettledGradingResult(qr, held) {
		return "待核"
	}
	if qr.MaxScore > 0 {
		return *qr.Score
	}
	switch qr.Verdict {
	case "correct":
		return "正确"
	case "partial":
		return "半对"
	case "wrong", "blank":
		return "错误"
	default:
		return "待核"
	}
}

func buildBatchGradesCSV(subs []sqlcgen.Submission, resBySub map[string][]sqlcgen.QuestionResult, slots []sqlcgen.PaperItem) string {
	return buildBatchGradesCSVWithHolds(subs, resBySub, slots, nil)
}

func buildBatchGradesCSVWithHolds(subs []sqlcgen.Submission, resBySub map[string][]sqlcgen.QuestionResult, slots []sqlcgen.PaperItem, held map[string]bool) string {
	return buildBatchGradesCSVWithState(subs, resBySub, slots, held, nil)
}

func buildBatchGradesCSVWithState(subs []sqlcgen.Submission, resBySub map[string][]sqlcgen.QuestionResult, slots []sqlcgen.PaperItem, held, anomalySubs map[string]bool) string {
	order := make(map[string]int32, len(slots))
	byNo := make(map[string][]string, len(slots))
	for _, item := range slots {
		order[item.ID] = item.OrderIndex
		no := normalizeQuestionNo(item.No)
		byNo[no] = append(byNo[no], item.ID)
	}
	results := make(map[string]map[string]*sqlcgen.QuestionResult, len(subs))
	type qCol struct {
		slot, questionNo string
		order            int32
		maxScore         float64
	}
	var cols []*qCol
	colMap := make(map[string]*qCol)
	for _, sub := range subs {
		if sub.Status != "done" {
			continue
		}
		bySlot := make(map[string]*sqlcgen.QuestionResult)
		results[sub.ID] = bySlot
		occurrences := make(map[string]int)
		for i := range resBySub[sub.ID] {
			qr := &resBySub[sub.ID][i]
			no := normalizeQuestionNo(qr.QuestionNo)
			n := occurrences[no]
			occurrences[no]++
			slot := derefStr(qr.PaperItemID)
			if slot == "" {
				slot = derefStr(qr.PaperQuestionID)
			}
			if slot == "" && n < len(byNo[no]) {
				slot = byNo[no][n]
			}
			if slot == "" {
				slot = fmt.Sprintf("legacy:%d:%s", n, no)
			}
			bySlot[slot] = qr
			col := colMap[slot]
			if col == nil {
				col = &qCol{slot: slot, questionNo: qr.QuestionNo, order: qr.OrderIndex}
				colMap[slot] = col
				cols = append(cols, col)
			}
			if index, ok := order[slot]; ok {
				col.order = index
			} else {
				// An older partial submission may have a compressed result order.
				col.order = max(col.order, qr.OrderIndex)
			}
			col.maxScore = max(col.maxScore, qr.MaxScore)
		}
	}
	sort.SliceStable(cols, func(i, j int) bool { return cols[i].order < cols[j].order })
	reserved := make(map[string]bool, len(cols))
	for _, col := range cols {
		reserved[normalizeQuestionNo(col.questionNo)] = true
	}
	used := make(map[string]bool, len(cols))
	for _, col := range cols {
		key := normalizeQuestionNo(col.questionNo)
		if !used[key] {
			used[key] = true
			continue
		}
		for seq := 2; ; seq++ {
			label := fmt.Sprintf("%s(%d)", col.questionNo, seq)
			if key := normalizeQuestionNo(label); !reserved[key] {
				col.questionNo = label
				reserved[key] = true
				break
			}
		}
	}

	header := []any{"答卷", "状态", "总分", "满分", "得分率", "存疑数", "失分题号", "高频错因"}
	for _, col := range cols {
		ms := col.maxScore
		label := "第" + col.questionNo + "题"
		if ms > 0 {
			label += fmt.Sprintf("(%s分)", formatCompactNumber(&ms))
		}
		header = append(header, label)
	}
	rows := make([][]any, 0, len(subs)+1)
	rows = append(rows, header)
	for _, sub := range subs {
		bySlot := results[sub.ID]
		var lostNos []string
		tagCnt := make(map[string]int)
		for _, col := range cols {
			if qr, ok := bySlot[col.slot]; ok && isSettledGradingResult(*qr, held) && qr.Verdict != "correct" {
				lostNos = append(lostNos, col.questionNo)
				if qr.ErrorTag != nil && *qr.ErrorTag != "" {
					tagCnt[*qr.ErrorTag]++
				}
			}
		}
		type tagPair struct {
			tag string
			cnt int
		}
		pairs := make([]tagPair, 0, len(tagCnt))
		for t, c := range tagCnt {
			pairs = append(pairs, tagPair{tag: t, cnt: c})
		}
		sort.Slice(pairs, func(i, j int) bool {
			if pairs[i].cnt != pairs[j].cnt {
				return pairs[i].cnt > pairs[j].cnt
			}
			return pairs[i].tag < pairs[j].tag
		})
		tagParts := make([]string, 0, len(pairs))
		for _, p := range pairs {
			lbl := errorTagLabelMap[p.tag]
			if lbl == "" {
				lbl = p.tag
			}
			tagParts = append(tagParts, fmt.Sprintf("%s×%d", lbl, p.cnt))
		}
		hasUnsettled := sub.NeedsReviewCount > 0 || anomalySubs[sub.ID]
		if !hasUnsettled && sub.Status == "done" {
			for _, qr := range resBySub[sub.ID] {
				if !isSettledGradingResult(qr, held) {
					hasUnsettled = true
					break
				}
			}
		}
		var totalCell any = sub.TotalScore
		rate := ""
		if hasUnsettled {
			totalCell = "待核"
		} else if sub.TotalScore != nil && sub.MaxScore != nil && *sub.MaxScore > 0 {
			rate = fmt.Sprintf("%.1f%%", (*sub.TotalScore / *sub.MaxScore)*100)
		}
		row := []any{
			sub.Label, sub.Status, totalCell, sub.MaxScore, rate,
			sub.NeedsReviewCount, strings.Join(lostNos, "、"), strings.Join(tagParts, "；"),
		}
		for _, col := range cols {
			if hit, ok := bySlot[col.slot]; ok {
				row = append(row, csvGradeWithHold(*hit, held))
			} else {
				row = append(row, "")
			}
		}
		rows = append(rows, row)
	}
	return buildCSV(rows)
}
