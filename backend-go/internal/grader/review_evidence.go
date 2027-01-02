package grader

import (
	"encoding/json"
	"fmt"
	"strings"
)

// ConsensusGroupSummary stores structured peer-group consensus metadata inside review_evidence
// so the review workbench can offer one-click batch arbitration for identical classmate answers.
type ConsensusGroupSummary struct {
	ConsensusGroupKey string `json:"consensusGroupKey"`
	CanonicalAnswer   string `json:"canonicalAnswer"`
	PeerCount         int    `json:"peerCount"`
	PartNo            string `json:"partNo,omitempty"`
}

// Stored outside the strict legacy recheck JSON. Preserve the original execution
// when a teacher replaces the active grade or resolves a disagreement.
type ReviewEvidence struct {
	HasIssues          bool                    `json:"-"`
	Primary            string                  `json:"primary"`
	Reading            string                  `json:"reading"`
	Reason             string                  `json:"reason"`
	IntentSummary      string                  `json:"intentSummary,omitempty"`
	QuestionToTeacher  string                  `json:"questionToTeacher,omitempty"`
	Alternatives       []ReadingOption         `json:"alternatives,omitempty"`
	Rubric             []RubricItem            `json:"rubric,omitempty"`
	Parts              []StandardPartItem      `json:"parts,omitempty"`
	FocusPartNos       []string                `json:"focusPartNos,omitempty"`
	BinaryObjective    bool                    `json:"binaryObjective,omitempty"`
	QuestionKind       string                  `json:"questionKind,omitempty"`
	Execution          json.RawMessage         `json:"execution,omitempty"`
	DecisionSource     string                  `json:"decisionSource,omitempty"`
	HardGateReason     string                  `json:"hardGateReason,omitempty"`
	PrimaryNeedsReview bool                    `json:"primaryNeedsReview,omitempty"`
	ConsensusGroupKey  string                  `json:"consensusGroupKey,omitempty"`
	CanonicalAnswer    string                  `json:"canonicalAnswer,omitempty"`
	PeerCount          int                     `json:"peerCount,omitempty"`
	ConsensusGroups    []ConsensusGroupSummary `json:"consensusGroups,omitempty"`
}

func isBinaryObjectiveQuestion(std *StandardItem, selectedOption *string, hasPartsOrSteps bool) bool {
	if hasPartsOrSteps {
		return false
	}
	if std != nil {
		if len(std.Rubric) > 0 || len(std.Parts) > 0 {
			return false
		}
		if isAtomicBinaryObjective(std) {
			return true
		}
		if selectedOption != nil && strings.TrimSpace(*selectedOption) != "" {
			if strings.TrimSpace(std.AnswerLatex) != "" {
				return isSingleChoiceAnswer(std.AnswerLatex) || isBooleanAnswerValue(std.AnswerLatex)
			}
			return isSingleChoiceAnswer(*selectedOption) || isBooleanAnswerValue(*selectedOption)
		}
		return false
	}
	if selectedOption != nil && strings.TrimSpace(*selectedOption) != "" {
		return isSingleChoiceAnswer(*selectedOption) || isBooleanAnswerValue(*selectedOption)
	}
	return false
}

func isPartialCreditOption(maxScore float64, a ReadingOption) bool {
	if a.Outcome == "partial" {
		return true
	}
	return maxScore > 0 && a.EarnedScore != nil && *a.EarnedScore > 1e-6 && *a.EarnedScore < maxScore-1e-6
}

func isBinaryObjectiveEvidence(e ReviewEvidence, primary, blind ReadingOption) bool {
	if len(e.Parts) > 0 || len(e.Rubric) > 0 || len(primary.PartScores) > 0 || len(blind.PartScores) > 0 ||
		len(primary.StepScores) > 0 || len(blind.StepScores) > 0 {
		return false
	}
	return e.BinaryObjective || e.QuestionKind == "boolean"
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
	var qKind string
	if std != nil {
		rubric = std.Rubric
		parts = std.Parts
		qKind = std.Kind
	}
	isBinary := isBinaryObjectiveQuestion(std, row.SelectedOption, len(row.PartResults) > 0 || len(row.StepScores) > 0)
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
		if isBinary && isPartialCreditOption(row.MaxScore, a) {
			continue
		}
		if err := a.Validate(row.MaxScore, rubric, parts); err != nil {
			continue
		}
		validAlts = append(validAlts, a)
	}
	hardGate := strings.TrimSpace(row.HardGateReason)
	primaryNeedsRev := row.PrimaryStatus == "needs_review"
	if q == "" && len(validAlts) == 0 && len(rubric) == 0 && len(parts) == 0 && len(row.FocusPartNos) == 0 && !isBinary && qKind == "" && hardGate == "" && !primaryNeedsRev {
		return nil
	}
	decisionSource := ""
	if hardGate == "cohort_consensus" {
		decisionSource = "cohort_consensus"
	}
	return &ReviewEvidence{
		Primary:            strings.TrimSpace(row.StudentAnswerLatex),
		QuestionToTeacher:  q,
		Alternatives:       validAlts,
		Rubric:             rubric,
		Parts:              parts,
		FocusPartNos:       row.FocusPartNos,
		BinaryObjective:    isBinary,
		QuestionKind:       qKind,
		DecisionSource:     decisionSource,
		HardGateReason:     hardGate,
		PrimaryNeedsReview: primaryNeedsRev,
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
