package grader

import "strings"

func IsUnlocatedMissedResult(aiMeta *AIMeta, teacherOverridden bool, anchorY *float64, score *float64, verdict string, pages []int, comment string) bool {
	return IsUnlocatedOmission(aiMeta == nil, teacherOverridden, anchorY, score, verdict, pages, comment)
}

// IsUnlocatedOmission also recognizes legacy rows that used [1] as a placeholder.
func IsUnlocatedOmission(noAI, teacherOverridden bool, anchorY, score *float64, verdict string, pages []int, comment string) bool {
	if len(pages) == 0 {
		return true
	}
	return noAI && !teacherOverridden && anchorY == nil && score == nil &&
		verdict == "review" && len(pages) == 1 && pages[0] == 1 &&
		(strings.Contains(comment, "AI 漏判本题") || strings.Contains(comment, "疑似缺页未交"))
}

// AggregatePartVerdict combines finalized parts, including unscored mastery decisions.
func AggregatePartVerdict(parts []GradedPartResult, sum, maxScore float64) string {
	allCorrect, allBlank, allWrong := true, true, true
	hasCredit := false
	for _, p := range parts {
		verdict := normalizeScoreVerdict(p.Verdict)
		if verdict == "correct" || verdict == "partial" {
			hasCredit = true
		}
		if verdict != "correct" {
			allCorrect = false
		}
		if verdict != "blank" {
			allBlank = false
		}
		if verdict != "wrong" {
			allWrong = false
		}
	}
	switch {
	case allCorrect:
		return "correct"
	case allBlank:
		return "blank"
	case allWrong:
		return "wrong"
	case maxScore == 0 && hasCredit:
		return "partial"
	case maxScore == 0:
		return "wrong"
	case sum >= maxScore-0.001:
		return "correct"
	case sum > 0:
		return "partial"
	default:
		return "wrong"
	}
}
