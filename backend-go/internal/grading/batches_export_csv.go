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

func csvSlot(qr sqlcgen.QuestionResult) string {
	if id := derefStr(qr.PaperItemID); id != "" {
		return id
	}
	if id := derefStr(qr.PaperQuestionID); id != "" {
		return id
	}
	return fmt.Sprintf("legacy:%d:%s", qr.OrderIndex, qr.QuestionNo)
}

func csvGrade(qr sqlcgen.QuestionResult) any {
	if qr.MaxScore > 0 {
		if qr.Score == nil {
			return "待核"
		}
		return *qr.Score
	}
	// Unscored verdicts can be final even without a numeric score.
	if qr.Status != "" && qr.Status != "ok" {
		return "待核"
	}
	if !isNullJSON(qr.Recheck) {
		var review struct {
			Status string `json:"status"`
		}
		if json.Unmarshal(qr.Recheck, &review) != nil || review.Status == "pending" {
			return "待核"
		}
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

func buildBatchGradesCSV(subs []sqlcgen.Submission, resBySub map[string][]sqlcgen.QuestionResult) string {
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
		for _, qr := range resBySub[sub.ID] {
			slot := csvSlot(qr)
			col := colMap[slot]
			if col == nil {
				col = &qCol{slot: slot, questionNo: qr.QuestionNo, order: qr.OrderIndex}
				colMap[slot] = col
				cols = append(cols, col)
			}
			col.maxScore = max(col.maxScore, qr.MaxScore)
		}
	}
	sort.SliceStable(cols, func(i, j int) bool { return cols[i].order < cols[j].order })
	used := make(map[string]bool)
	for _, col := range cols {
		base := col.questionNo
		for seq := 2; used[normalizeQuestionNo(col.questionNo)]; seq++ {
			col.questionNo = fmt.Sprintf("%s(%d)", base, seq)
		}
		used[normalizeQuestionNo(col.questionNo)] = true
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
		bySlot := make(map[string]sqlcgen.QuestionResult)
		for _, qr := range resBySub[sub.ID] {
			bySlot[csvSlot(qr)] = qr
		}
		var lostNos []string
		tagCnt := make(map[string]int)
		for _, col := range cols {
			if qr, ok := bySlot[col.slot]; ok && qr.Verdict != "correct" {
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
		rate := ""
		if sub.TotalScore != nil && sub.MaxScore != nil && *sub.MaxScore > 0 {
			rate = fmt.Sprintf("%.1f%%", (*sub.TotalScore / *sub.MaxScore)*100)
		}
		row := []any{
			sub.Label, sub.Status, sub.TotalScore, sub.MaxScore, rate,
			sub.NeedsReviewCount, strings.Join(lostNos, "、"), strings.Join(tagParts, "；"),
		}
		for _, col := range cols {
			if hit, ok := bySlot[col.slot]; ok {
				row = append(row, csvGrade(hit))
			} else {
				row = append(row, "")
			}
		}
		rows = append(rows, row)
	}
	return buildCSV(rows)
}
