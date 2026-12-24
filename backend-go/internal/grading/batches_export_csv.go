package grading

import (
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

func buildBatchGradesCSV(subs []sqlcgen.Submission, resBySub map[string][]sqlcgen.QuestionResult) string {
	type qCol struct {
		normNo     string
		questionNo string
		maxScore   float64
	}
	colMap := make(map[string]*qCol)
	for _, sub := range subs {
		if sub.Status != "done" {
			continue
		}
		for _, qr := range resBySub[sub.ID] {
			nk := normalizeQuestionNo(qr.QuestionNo)
			if existing, ok := colMap[nk]; ok {
				if qr.MaxScore > existing.maxScore {
					existing.maxScore = qr.MaxScore
				}
			} else {
				colMap[nk] = &qCol{normNo: nk, questionNo: qr.QuestionNo, maxScore: qr.MaxScore}
			}
		}
	}
	cols := make([]*qCol, 0, len(colMap))
	for _, c := range colMap {
		cols = append(cols, c)
	}
	sort.Slice(cols, func(i, j int) bool {
		return naturalQuestionCompare(cols[i].questionNo, cols[j].questionNo) < 0
	})

	header := []any{"答卷", "状态", "总分", "满分", "得分率", "存疑数", "失分题号", "高频错因"}
	for _, col := range cols {
		ms := col.maxScore
		header = append(header, fmt.Sprintf("第%s题(%s分)", col.questionNo, formatCompactNumber(&ms)))
	}
	rows := make([][]any, 0, len(subs)+1)
	rows = append(rows, header)
	for _, sub := range subs {
		qrs := resBySub[sub.ID]
		byNorm := make(map[string]sqlcgen.QuestionResult)
		var lostNos []string
		tagCnt := make(map[string]int)
		for _, qr := range qrs {
			nk := normalizeQuestionNo(qr.QuestionNo)
			if _, ok := byNorm[nk]; !ok {
				byNorm[nk] = qr
			}
			if qr.Verdict != "correct" {
				lostNos = append(lostNos, qr.QuestionNo)
				if qr.ErrorTag != nil && *qr.ErrorTag != "" {
					tagCnt[*qr.ErrorTag]++
				}
			}
		}
		sort.Slice(lostNos, func(i, j int) bool { return naturalQuestionCompare(lostNos[i], lostNos[j]) < 0 })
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
			if hit, ok := byNorm[col.normNo]; ok {
				if hit.Score != nil {
					row = append(row, *hit.Score)
				} else {
					row = append(row, "待核")
				}
			} else {
				row = append(row, "")
			}
		}
		rows = append(rows, row)
	}
	return buildCSV(rows)
}
