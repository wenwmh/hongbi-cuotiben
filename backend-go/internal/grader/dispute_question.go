package grader

import (
	"fmt"
	"strings"
)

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

func DisputeQuestion(a, b ReadingOption, question, fallback string) string {
	if strings.TrimSpace(question) != "" {
		return question
	}
	if differentReadings(a.Reading, b.Reading) {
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
			if differentReadings(left.StudentAnswerLatex, right.StudentAnswerLatex) {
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
	if reading := firstNonEmpty(a.Reading, b.Reading); reading != "" {
		return fmt.Sprintf("学生最终保留的作答是「%s」吗？", reading)
	}
	if len(a.StepScores) > 0 {
		return fmt.Sprintf("「%s」这一步是否满足采分要求？", a.StepScores[0].Step)
	}
	if issue := firstNonEmpty(b.Rationale, a.Rationale); issue != "" {
		return fmt.Sprintf("对照原卷，是否同意「%s」？", TruncateRunes(issue, 180))
	}
	return fallback
}
