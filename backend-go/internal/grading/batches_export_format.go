package grading

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func (s *Service) listHeldResultIDs(ctx context.Context, subIDs []string) (map[string]bool, error) {
	return queryHeldResultIDs(ctx, s.pool, subIDs)
}

func queryHeldResultIDs(ctx context.Context, db sqlcgen.DBTX, subIDs []string) (map[string]bool, error) {
	held := make(map[string]bool)
	if len(subIDs) == 0 || db == nil {
		return held, nil
	}
	rows, err := db.Query(ctx, `SELECT id FROM question_results WHERE submission_id = ANY($1::text[]) AND review_hold IS NOT NULL`, subIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			return nil, err
		}
		held[rid] = true
	}
	return held, rows.Err()
}

var (
	verdictSymbolMap = map[string]string{
		"correct": "✓",
		"partial": "△",
		"wrong":   "×",
		"blank":   "×",
		"review":  "?",
	}
	errorTagLabelMap = map[string]string{
		"calculation": "计算错误",
		"concept":     "概念/公式错误",
		"reading":     "审题偏差",
		"case_miss":   "漏讨论/漏解",
		"strategy":    "思路受阻",
		"blank":       "未作答",
		"other":       "其他问题",
	}
	cjkMissingReplacer = strings.NewReplacer(
		"ℝ", "R",
		"ℤ", "Z",
		"ℕ", "N",
		"ℚ", "Q",
		"ℂ", "C",
		"⟹", "=>",
		"⟺", "<=>",
		"⟸", "<=",
		"∉", "不属于",
	)
	reAnnSpaces = regexp.MustCompile(`[\r\n\t\s]+`)
	reSentence  = regexp.MustCompile(`[。！？;；]`)
)

func sanitizeAnnotationSegment(raw string) string {
	clean := strings.ToValidUTF8(raw, "\uFFFD")
	clean = cjkMissingReplacer.Replace(clean)
	var b strings.Builder
	for _, r := range clean {
		if (r >= 0x1F000 && r <= 0x1FFFF) || r == 0xFE0E || r == 0xFE0F || r == 0x200D || r == 0x20E3 {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(reAnnSpaces.ReplaceAllString(b.String(), " "))
}

func firstSentence(raw string) string {
	cleaned := sanitizeAnnotationSegment(raw)
	if cleaned == "" {
		return ""
	}
	for _, seg := range reSentence.Split(cleaned, -1) {
		if tr := strings.TrimSpace(seg); tr != "" {
			return tr
		}
	}
	return cleaned
}

func truncateAnnotationCodePoints(raw string, maxChars int, ellipsis bool) string {
	clean := strings.ToValidUTF8(raw, "\uFFFD")
	runes := []rune(clean)
	if len(runes) <= maxChars {
		return clean
	}
	if ellipsis && maxChars > 1 {
		return string(runes[:maxChars-1]) + "…"
	}
	return string(runes[:maxChars])
}

func formatCompactNumber(v *float64) string {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return "—"
	}
	if math.Trunc(*v) == *v {
		return strconv.FormatInt(int64(*v), 10)
	}
	return strconv.FormatFloat(round2(*v), 'f', -1, 64)
}

func formatScoreOrReview(v *float64) string {
	if v == nil {
		return "待核"
	}
	return formatCompactNumber(v)
}

func formatAnnotationText(r sqlcgen.QuestionResult, mode string) string {
	return formatAnnotationTextWithHold(r, mode, nil)
}

func formatAnnotationTextWithHold(r sqlcgen.QuestionResult, mode string, held map[string]bool) string {
	qNo := sanitizeAnnotationSegment(r.QuestionNo)
	if qNo == "" {
		qNo = strings.TrimSpace(r.QuestionNo)
	}
	maxVal := r.MaxScore
	if !isSettledGradingResult(r, held) {
		head := fmt.Sprintf("? %s：待核/%s", qNo, formatCompactNumber(&maxVal))
		return truncateAnnotationCodePoints(head, 150, false)
	}
	sym := verdictSymbolMap[r.Verdict]
	if sym == "" {
		sym = "?"
	}
	head := fmt.Sprintf("%s %s：%s/%s", sym, qNo, formatScoreOrReview(r.Score), formatCompactNumber(&maxVal))
	if mode == "compact" || r.Verdict == "correct" {
		return truncateAnnotationCodePoints(head, 150, false)
	}
	var lostSteps []StepScoreItem
	if !r.StepScoresOverridden {
		for _, st := range parseStepScores(r.StepScores) {
			if st.Score < st.MaxScore {
				lostSteps = append(lostSteps, st)
			}
		}
	}
	var reason string
	if len(lostSteps) > 0 {
		first := lostSteps[0]
		step := sanitizeAnnotationSegment(first.Step)
		note := firstSentence(first.Note)
		if note != "" {
			reason = fmt.Sprintf("%s（%s）", step, note)
		} else {
			sc, ms := first.Score, first.MaxScore
			reason = fmt.Sprintf("%s（%s/%s）", step, formatCompactNumber(&sc), formatCompactNumber(&ms))
		}
	} else {
		reason = firstSentence(r.Comment)
	}
	tagText := ""
	if r.ErrorTag != nil {
		if lbl, ok := errorTagLabelMap[*r.ErrorTag]; ok {
			tagText = "[" + lbl + "]"
		}
	}
	var parts []string
	if tagText != "" {
		parts = append(parts, tagText)
	}
	if reason != "" {
		parts = append(parts, reason)
	}
	detail := strings.Join(parts, " ")
	full := head
	if detail != "" {
		full = head + "｜" + detail
	}
	return truncateAnnotationCodePoints(full, 150, true)
}

func contentDispositionAttachment(filename, fallback string) string {
	safeFallback := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, fallback)
	if safeFallback == "" {
		safeFallback = "download"
	}
	encoded := url.PathEscape(filename)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, safeFallback, encoded)
}

func resultsSnapshotEqual(a, b []sqlcgen.QuestionResult) bool {
	if len(a) != len(b) {
		return false
	}
	va := make([]QuestionResultView, len(a))
	vb := make([]QuestionResultView, len(b))
	for i := range a {
		va[i] = toQuestionResultView(a[i])
		vb[i] = toQuestionResultView(b[i])
	}
	ra, _ := json.Marshal(va)
	rb, _ := json.Marshal(vb)
	return string(ra) == string(rb)
}
