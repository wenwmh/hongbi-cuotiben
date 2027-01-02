package grader

import (
	"context"
	"regexp"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"golang.org/x/text/unicode/norm"
)

var (
	reStudentNamePrefix = regexp.MustCompile(`^(?i)(?:学生|考生|答卷|同学)?\s*(?:姓名|名字|name)\s*[:：=]?\s*`)
	reMultiWS           = regexp.MustCompile(`\s+`)
)

var nonNameExactSet = map[string]bool{
	"未写": true, "未填": true, "未填写": true, "无": true, "空": true, "空白": true,
	"无法辨认": true, "看不清": true, "字迹不清": true, "未知": true, "匿名": true,
	"学生": true, "考生": true, "姓名": true, "名字": true, "待填": true, "待定": true,
	"待确认": true, "无名": true, "无名氏": true,
	"none": true, "null": true, "unknown": true, "na": true, "student": true, "anonymous": true,
}

var nonNameSubstrings = []string{
	"试卷", "试题", "测试", "测验", "出门考", "入门考", "周测", "月考", "期中", "期末",
	"模拟", "联考", "作业", "练习", "习题", "错题", "答卷", "答题卡", "答题纸",
	"班级", "学校", "中学", "小学", "学院", "年级", "初一", "初二", "初三", "高一", "高二", "高三",
	"数学", "物理", "化学", "语文", "英语", "生物", "历史", "地理", "政治", "道法", "科学",
	"总分", "得分", "满分", "学号", "考号", "座号", "日期", "时间", "页码", "实验", "专题", "讲义",
}

var nonNameASCIIWords = map[string]bool{
	"exam": true, "test": true, "quiz": true, "paper": true, "homework": true,
	"math": true, "physics": true, "chemistry": true, "english": true,
	"class": true, "grade": true, "school": true, "page": true, "sheet": true,
}

func windowHasPage(pages []agent.PageImage, page int) bool {
	for _, p := range pages {
		if p.Page == page {
			return true
		}
	}
	return false
}

func gradesOutputSchemaForWindow(includeFirstPageName bool) map[string]any {
	if !includeFirstPageName {
		return gradesOutputJSONSchema
	}
	baseProps, _ := gradesOutputJSONSchema["properties"].(map[string]any)
	props := make(map[string]any, len(baseProps)+1)
	for k, v := range baseProps {
		props[k] = v
	}
	props["detected_student_name"] = map[string]any{"type": "string"}
	out := make(map[string]any, len(gradesOutputJSONSchema))
	for k, v := range gradesOutputJSONSchema {
		out[k] = v
	}
	out["properties"] = props
	return out
}

func trimOuterNamePunct(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		if unicode.IsSpace(r) {
			return true
		}
		switch r {
		case '_', '-', '—', '–', '·', '•', ':', '：', ',', '，', '.', '。', ';', '；',
			'!', '！', '?', '？', '(', ')', '（', '）', '[', ']', '【', '】', '《', '》',
			'"', '\'', '“', '”', '‘', '’', '/', '\\', '|', '=':
			return true
		}
		return false
	})
}

func collapseNameSpaces(s string) string {
	collapsed := reMultiWS.ReplaceAllString(strings.TrimSpace(s), " ")
	runes := []rune(collapsed)
	var b strings.Builder
	b.Grow(len(collapsed))
	for i, r := range runes {
		if r == ' ' && i > 0 && i+1 < len(runes) {
			if unicode.Is(unicode.Han, runes[i-1]) || unicode.Is(unicode.Han, runes[i+1]) {
				continue
			}
		}
		b.WriteRune(r)
	}
	return b.String()
}

func normalizeTitleForNameCheck(raw string) string {
	s := strings.ToLower(norm.NFKC.String(StripNul(raw)))
	var b strings.Builder
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// cleanDetectedStudentName sanitizes and validates a handwritten student name extracted
// from page 1 of a submission, rejecting exam titles, subjects, labels, and noise.
func cleanDetectedStudentName(raw, batchTitle, paperTitle string) string {
	s := norm.NFKC.String(strings.TrimSpace(StripNul(raw)))
	if s == "" {
		return ""
	}
	s = collapseNameSpaces(s)
	for {
		s = trimOuterNamePunct(s)
		next := strings.TrimSpace(reStudentNamePrefix.ReplaceAllString(s, ""))
		next = trimOuterNamePunct(next)
		if next == s {
			break
		}
		s = next
	}
	s = collapseNameSpaces(s)
	s = trimOuterNamePunct(s)
	runes := []rune(s)
	if len(runes) < 2 || len(runes) > 20 {
		return ""
	}
	letterCount := 0
	for _, r := range runes {
		switch {
		case unicode.IsLetter(r):
			letterCount++
		case r == ' ' || r == '·' || r == '•' || r == '-' || r == '\'':
		default:
			return ""
		}
	}
	if letterCount < 2 {
		return ""
	}
	low := strings.ToLower(s)
	if nonNameExactSet[low] {
		return ""
	}
	for _, kw := range nonNameSubstrings {
		if strings.Contains(low, kw) {
			return ""
		}
	}
	for _, tok := range strings.FieldsFunc(low, func(r rune) bool { return !unicode.IsLetter(r) }) {
		if nonNameASCIIWords[tok] {
			return ""
		}
	}
	normCand := normalizeTitleForNameCheck(s)
	if normCand == "" {
		return ""
	}
	candRunes := len([]rune(normCand))
	for _, title := range []string{batchTitle, paperTitle} {
		normTitle := normalizeTitleForNameCheck(title)
		if normTitle == "" {
			continue
		}
		if normCand == normTitle {
			return ""
		}
		if candRunes >= 4 && strings.Contains(normTitle, normCand) {
			return ""
		}
	}
	return s
}

func persistDetectedStudentNameTx(ctx context.Context, tx pgx.Tx, subID, rawName, batchTitle, paperTitle string) error {
	detectedName := cleanDetectedStudentName(rawName, batchTitle, paperTitle)
	if detectedName == "" {
		return nil
	}
	_, err := tx.Exec(ctx,
		`UPDATE submissions SET detected_student_name = $2 WHERE id = $1 AND coalesce(detected_student_name, '') = ''`,
		subID, detectedName,
	)
	return err
}
