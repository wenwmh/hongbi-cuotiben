package grader

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// A retry reuses the saved primary grade. Usage from earlier calls is merged
// from the locked row at commit, as for a normal single-question regrade.
func restorePrimary(row sqlcgen.QuestionResult) (*GradedQuestion, error) {
	primary := &GradedQuestion{
		QuestionNo: row.QuestionNo, Page: int(row.Page), AnchorY: row.AnchorY, SelectedOption: row.SelectedOption,
		Score: row.Score, MaxScore: row.MaxScore, Verdict: row.Verdict, Status: "needs_review",
		StudentAnswerLatex: row.StudentAnswerLatex, Comment: row.Comment, ErrorTag: row.ErrorTag,
		WrongExcerptLatex: row.WrongExcerptLatex, StepScoresOverridden: row.StepScoresOverridden,
	}
	for _, field := range []struct {
		raw  []byte
		dest any
	}{
		{row.Pages, &primary.Pages}, {row.StudentSteps, &primary.StudentSteps},
		{row.StepScores, &primary.StepScores}, {row.PartResults, &primary.PartResults}, {row.AnswerRegions, &primary.AnswerRegions},
	} {
		if len(field.raw) > 0 {
			if err := json.Unmarshal(field.raw, field.dest); err != nil {
				return nil, err
			}
		}
	}
	for _, audit := range []RecheckAuditRecord{
		{Status: RecheckAuditFailed}, {Status: RecheckAuditSkipped, Reason: "budget_exceeded"}, {Status: RecheckAuditSkipped, Reason: "provider_unavailable"},
	} {
		primary.Comment = strings.TrimSpace(strings.TrimSuffix(primary.Comment, incompleteRecheckMessage(audit)))
	}
	return primary, nil
}
