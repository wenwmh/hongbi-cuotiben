package grader

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Stored outside the strict legacy recheck JSON. Preserve the original execution
// when a teacher replaces the active grade or resolves a disagreement.
type ReviewEvidence struct {
	HasIssues         bool               `json:"-"`
	Primary           string             `json:"primary"`
	Reading           string             `json:"reading"`
	Reason            string             `json:"reason"`
	IntentSummary     string             `json:"intentSummary,omitempty"`
	QuestionToTeacher string             `json:"questionToTeacher,omitempty"`
	Alternatives      []ReadingOption    `json:"alternatives,omitempty"`
	Rubric            []RubricItem       `json:"rubric,omitempty"`
	Parts             []StandardPartItem `json:"parts,omitempty"`
	FocusPartNos      []string           `json:"focusPartNos,omitempty"`
	Execution         json.RawMessage    `json:"execution,omitempty"`
	DecisionSource    string             `json:"decisionSource,omitempty"`
}

type ReadingOption struct {
	Label       string             `json:"label,omitempty"`
	Reading     string             `json:"reading"`
	Outcome     string             `json:"outcome"`
	EarnedScore *float64           `json:"earnedScore"`
	Rationale   string             `json:"rationale"`
	StepScores  []StepScoreItem    `json:"stepScores,omitempty"`
	PartScores  []GradedPartResult `json:"partScores,omitempty"`
}

func (a ReadingOption) SameGrade(b ReadingOption) bool {
	return a.Outcome == b.Outcome && sameOptScore(a.EarnedScore, b.EarnedScore) &&
		!differentReadings(a.Reading, b.Reading) &&
		!haveStepScoreDisagreement(a.StepScores, b.StepScores) && !HavePartResultsDisagreement(a.PartScores, b.PartScores)
}

func (a *ReadingOption) Validate(maxScore float64, rubric []RubricItem, specs []StandardPartItem) error {
	if a.EarnedScore == nil || a.Outcome == "incorrect" || len(a.PartScores) > 20 ||
		ValidateScoreVerdictInvariant(a.Outcome, a.EarnedScore, maxScore) != nil {
		return fmt.Errorf("复核候选得分无效")
	}
	if RoundScore2(*a.EarnedScore) != *a.EarnedScore {
		return fmt.Errorf("候选分数最多保留两位小数")
	}
	if err := validatePartSteps(GradedPartResult{Score: a.EarnedScore, StepScores: a.StepScores}); err != nil {
		return err
	}
	if len(rubric) > 0 {
		steps, errs := MatchStepScoresToRubric("候选", a.StepScores, rubric)
		if len(errs) > 0 {
			return fmt.Errorf("%s", errs[0])
		}
		a.StepScores = steps
	}
	parts, err := NormalizeParts(a.PartScores, specs)
	if err != nil {
		return err
	}
	if violations := ValidateCompositePartResultsInvariant(a.Outcome, a.EarnedScore, maxScore, parts); len(violations) > 0 {
		return fmt.Errorf("%s", violations[0].Message)
	}
	a.PartScores = parts
	return nil
}

// BuildPrimaryReviewEvidence validates and packages optional primary-grader questionToTeacher
// and alternatives when a single-pass question is flagged needs_review (even when recheck_mode is off).
func BuildPrimaryReviewEvidence(row GradedQuestion, std *StandardItem) *ReviewEvidence {
	q := TruncateRunes(strings.TrimSpace(StripNul(row.QuestionToTeacher)), 500)
	var rubric []RubricItem
	var parts []StandardPartItem
	if std != nil {
		rubric = std.Rubric
		parts = std.Parts
	}
	var validAlts []ReadingOption
	for _, raw := range row.Alternatives {
		if len(validAlts) >= 3 {
			break
		}
		a := raw
		a.Label = TruncateRunes(strings.TrimSpace(StripNul(a.Label)), 60)
		a.Reading = strings.TrimSpace(StripNul(a.Reading))
		if a.Reading == "" {
			a.Reading = strings.TrimSpace(row.StudentAnswerLatex)
		}
		a.Rationale = CleanReviewRequestTail(TruncateRunes(strings.TrimSpace(StripNul(a.Rationale)), 500))
		if len([]rune(a.Reading)) > 4000 || strings.ContainsRune(a.Reading+a.Rationale, 0) {
			continue
		}
		if len(row.StepScores) > 0 && len(a.StepScores) == 0 && len(rubric) == 0 {
			continue
		}
		if (len(row.PartResults) > 0 || len(parts) > 0) && len(a.PartScores) == 0 {
			continue
		}
		if err := a.Validate(row.MaxScore, rubric, parts); err != nil {
			continue
		}
		validAlts = append(validAlts, a)
	}
	if q == "" && len(validAlts) == 0 && len(rubric) == 0 && len(parts) == 0 && len(row.FocusPartNos) == 0 {
		return nil
	}
	return &ReviewEvidence{
		Primary:           strings.TrimSpace(row.StudentAnswerLatex),
		QuestionToTeacher: q,
		Alternatives:      validAlts,
		Rubric:            rubric,
		Parts:             parts,
		FocusPartNos:      row.FocusPartNos,
	}
}

func (out *rawRecheckOutput) validateReadings(maxScore float64, std *StandardItem) error {
	switch out.Reason {
	case "", "reading_diff", "step_score", "composite_part", "stroke_annotation", "missing_page":
	default:
		return fmt.Errorf("无效的复核原因")
	}
	out.Reading = strings.TrimSpace(StripNul(out.Reading))
	out.QuestionToTeacher = TruncateRunes(strings.TrimSpace(StripNul(out.QuestionToTeacher)), 500)
	out.IntentSummary = TruncateRunes(strings.TrimSpace(StripNul(out.IntentSummary)), 2000)
	if len([]rune(out.Reading)) > 4000 || len(out.Alternatives) > 2 {
		return fmt.Errorf("复核读数过长或候选过多")
	}
	if std == nil {
		std = &StandardItem{}
	}
	for i := range out.Alternatives {
		a := &out.Alternatives[i]
		if strings.TrimSpace(a.Reading) == "" || len([]rune(a.Reading)) > 4000 || len([]rune(a.Rationale)) > 500 ||
			strings.ContainsRune(a.Reading+a.Rationale, 0) || (len(out.StepScores) > 0 && len(a.StepScores) == 0) ||
			(len(out.PartResults) > 0 && len(a.PartScores) != len(out.PartResults)) {
			return fmt.Errorf("复核候选读数或明细无效")
		}
		if err := a.Validate(maxScore, std.Rubric, std.Parts); err != nil {
			return err
		}
	}
	return nil
}
