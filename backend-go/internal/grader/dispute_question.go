package grader

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	focusDoubtSentence       = regexp.MustCompile(`(?:复核|核对|冲突|歧义|涂改|模糊|不清|存疑|不充分|未明确|没有清晰|不足|漏|待定|待核|缺少|写反|一般不成立|直接与|等同)`)
	reviewTailPattern        = regexp.MustCompile(`[，,；;\s]*(?:请教师(?:人工)?(?:复核|核对|裁定|确认)|供教师(?:复核|核对)|请人工(?:复核|核对|确认))[。！!]?$`)
	proseCommentaryReadingRe = regexp.MustCompile(`(?:最后结果为|最终保留结果为|最后一行为|意在使用|但相似|却写|有误|未写明|难以可靠辨认|经涂改)`)
)

// IsShortAtomicReading reports whether s is a concise single-line formula/answer reading
// suitable for "学生写的是「A」还是「B」？" and compact option-card reading badges.
func IsShortAtomicReading(s string) bool {
	t := strings.TrimSpace(s)
	if t == "" || len([]rune(t)) > 42 {
		return false
	}
	if strings.ContainsAny(t, "\n\r。；;∵∴") || strings.Contains(t, "\\therefore") || strings.Contains(t, "\\because") {
		return false
	}
	return !proseCommentaryReadingRe.MatchString(t)
}

// IsAdoptableAnswerReading reports whether s is an actual answer/formula transcript rather than
// multi-sentence proof commentary that would corrupt question_results.student_answer_latex.
func IsAdoptableAnswerReading(s string) bool {
	t := strings.TrimSpace(s)
	if t == "" || len([]rune(t)) > 120 {
		return false
	}
	if strings.ContainsAny(t, "\n\r。") || strings.Contains(t, "∵") || strings.Contains(t, "\\because") {
		return false
	}
	return !proseCommentaryReadingRe.MatchString(t)
}

// CleanReviewRequestTail removes internal "请教师复核" trailing boilerplate so prompts
// and finalized student comments read cleanly.
func CleanReviewRequestTail(text string) string {
	s := strings.TrimSpace(text)
	if s == "" {
		return ""
	}
	cleaned := strings.TrimSpace(reviewTailPattern.ReplaceAllString(s, ""))
	cleaned = strings.TrimRight(cleaned, "，,；; ")
	if cleaned == "" {
		return s
	}
	if strings.HasSuffix(s, "。") && !strings.HasSuffix(cleaned, "。") && !strings.HasSuffix(cleaned, "？") {
		return cleaned + "。"
	}
	return cleaned
}

func stepQuestion(a, b []StepScoreItem, prefix string) string {
	for _, left := range a {
		for _, right := range b {
			same := left.StepID != "" && left.StepID == right.StepID
			if left.StepID == "" || right.StepID == "" {
				same = NormalizeRubricStep(left.Step) == NormalizeRubricStep(right.Step)
			}
			if same && !SameScore(left.Score, right.Score) {
				return fmt.Sprintf("在「%s%s」上应给 %g 分还是 %g 分？", prefix, left.Step, left.Score, right.Score)
			}
		}
	}
	return ""
}

func singlePassPartQuestion(parts []GradedPartResult) string {
	if len(parts) == 0 {
		return ""
	}
	var focus []GradedPartResult
	for _, p := range parts {
		if p.Verdict == "review" || p.Verdict == "partial" || p.Score == nil ||
			(p.MaxScore > 0 && p.Score != nil && *p.Score > 0 && *p.Score < p.MaxScore) {
			focus = append(focus, p)
		}
	}
	if len(focus) == 1 {
		p := focus[0]
		if p.MaxScore == 0 {
			return fmt.Sprintf("小问 %s 的掌握情况应判「正确」「半对」还是「错误」？", p.PartNo)
		}
		return fmt.Sprintf("请裁定小问 %s 的给分方案（满分 %g 分）", p.PartNo, p.MaxScore)
	}
	if len(focus) > 1 {
		nos := make([]string, 0, len(focus))
		for _, p := range focus {
			if p.PartNo != "" {
				nos = append(nos, p.PartNo)
			}
		}
		if len(nos) > 0 {
			return fmt.Sprintf("请核对小问 %s 的作答，选择判分方案", strings.Join(nos, "、"))
		}
	}
	return ""
}

func singlePassStepQuestion(steps []StepScoreItem) string {
	if len(steps) == 0 {
		return ""
	}
	for _, s := range steps {
		if s.Score > 0 && s.Score < s.MaxScore {
			return fmt.Sprintf("步骤「%s」应给多少分（满分 %g 分）？", TruncateRunes(strings.TrimSpace(s.Step), 26), s.MaxScore)
		}
	}
	for _, s := range steps {
		if s.Score == 0 && s.MaxScore > 0 && strings.TrimSpace(s.Note) != "" {
			return fmt.Sprintf("请核对「%s」是否达标，选择给分方案", TruncateRunes(strings.TrimSpace(s.Step), 26))
		}
	}
	return ""
}

func conciseRationaleQuestion(rationale string) string {
	clean := strings.TrimSpace(rationale)
	if clean == "" {
		return ""
	}
	parts := strings.FieldsFunc(clean, func(r rune) bool {
		return r == '。' || r == '！' || r == '？' || r == '\n'
	})
	for _, seg := range parts {
		s := strings.TrimSpace(seg)
		if s != "" && focusDoubtSentence.MatchString(s) {
			stripped := strings.TrimSuffix(CleanReviewRequestTail(s), "。")
			return TruncateRunes(stripped, 96)
		}
	}
	return ""
}

func DisputeQuestion(a, b ReadingOption, question, fallback string) string {
	if strings.TrimSpace(question) != "" {
		return CleanReviewRequestTail(question)
	}
	if differentReadings(a.Reading, b.Reading) && IsShortAtomicReading(a.Reading) && IsShortAtomicReading(b.Reading) {
		return fmt.Sprintf("学生写的是「%s」还是「%s」？", a.Reading, b.Reading)
	}
	if prompt := stepQuestion(a.StepScores, b.StepScores, ""); prompt != "" {
		return prompt
	}
	for _, left := range a.PartScores {
		for _, right := range b.PartScores {
			if NormalizeQuestionNo(left.PartNo) != NormalizeQuestionNo(right.PartNo) {
				continue
			}
			if differentReadings(left.StudentAnswerLatex, right.StudentAnswerLatex) &&
				IsShortAtomicReading(left.StudentAnswerLatex) && IsShortAtomicReading(right.StudentAnswerLatex) {
				return fmt.Sprintf("小问 %s 写的是「%s」还是「%s」？", left.PartNo, left.StudentAnswerLatex, right.StudentAnswerLatex)
			}
			if prompt := stepQuestion(left.StepScores, right.StepScores, left.PartNo+" · "); prompt != "" {
				return prompt
			}
			if !sameOptScore(left.Score, right.Score) {
				return fmt.Sprintf("小问 %s 的得分是 %s 还是 %s？", left.PartNo, fmtScore(left.Score), fmtScore(right.Score))
			}
		}
	}
	if a.EarnedScore != nil && b.EarnedScore != nil && !sameOptScore(a.EarnedScore, b.EarnedScore) {
		return fmt.Sprintf("按采分标准，本题应给 %g 分还是 %g 分？", *a.EarnedScore, *b.EarnedScore)
	}
	// Specific domain doubt in rationale takes priority over generic step/part templates,
	// unless a single subquestion or partial step explicitly carries the uncertainty.
	parts := a.PartScores
	if len(parts) == 0 {
		parts = b.PartScores
	}
	if prompt := singlePassPartQuestion(parts); prompt != "" {
		return prompt
	}
	if prompt := conciseRationaleQuestion(firstNonEmpty(a.Rationale, b.Rationale)); prompt != "" {
		return prompt
	}
	if prompt := conciseRationaleQuestion(b.Rationale); prompt != "" {
		return prompt
	}
	if a.Outcome != "" && b.Outcome != "" && a.Outcome != b.Outcome && a.Outcome != "review" && b.Outcome != "review" {
		return fmt.Sprintf("初审判定「%s」、独立复核判定「%s」，请对照原卷裁定掌握情况", verdictLabelCN(a.Outcome), verdictLabelCN(b.Outcome))
	}
	steps := a.StepScores
	if len(steps) == 0 {
		steps = b.StepScores
	}
	if prompt := singlePassStepQuestion(steps); prompt != "" {
		return prompt
	}
	if reading := strings.TrimSpace(firstNonEmpty(a.Reading, b.Reading)); IsShortAtomicReading(reading) {
		return fmt.Sprintf("对照原卷，确认学生作答「%s」的判分方案", reading)
	}
	if issue := firstNonEmpty(a.Rationale, b.Rationale); issue != "" {
		return TruncateRunes(strings.TrimSuffix(CleanReviewRequestTail(issue), "。"), 96)
	}
	return fallback
}
