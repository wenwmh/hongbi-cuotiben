package grader

import (
	"fmt"
	"strings"
)

// Stored outside the strict legacy recheck JSON.
type ReviewEvidence struct {
	Primary      string          `json:"primary"`
	Reading      string          `json:"reading"`
	Reason       string          `json:"reason"`
	Alternatives []ReadingOption `json:"alternatives,omitempty"`
}

type ReadingOption struct {
	Reading     string   `json:"reading"`
	Outcome     string   `json:"outcome"`
	EarnedScore *float64 `json:"earnedScore"`
	Rationale   string   `json:"rationale"`
}

func (out *rawRecheckOutput) validateReadings(maxScore float64, std *StandardItem) error {
	switch out.Reason {
	case "", "reading_diff", "step_score", "composite_part", "stroke_annotation", "missing_page":
	default:
		return fmt.Errorf("无效的复核原因")
	}
	out.Reading = strings.TrimSpace(StripNul(out.Reading))
	if len([]rune(out.Reading)) > 4000 || len(out.Alternatives) > 2 {
		return fmt.Errorf("复核读数过长或候选过多")
	}
	if len(out.Alternatives) > 0 && (out.Score == nil || len(out.PartResults) > 0 || len(out.StepScores) > 0 ||
		(std != nil && (len(std.Parts) > 0 || len(std.Rubric) > 0))) {
		return fmt.Errorf("分步题需提供完整复核明细")
	}
	for _, a := range out.Alternatives {
		if strings.TrimSpace(a.Reading) == "" || len([]rune(a.Reading)) > 4000 || len([]rune(a.Rationale)) > 500 ||
			strings.ContainsRune(a.Reading+a.Rationale, 0) || a.EarnedScore == nil || a.Outcome == "incorrect" ||
			ValidateScoreVerdictInvariant(a.Outcome, a.EarnedScore, maxScore) != nil {
			return fmt.Errorf("复核候选读数或得分无效")
		}
	}
	return nil
}
