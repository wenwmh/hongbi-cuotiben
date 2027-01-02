package grader

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// Retry the blind read with the original location evidence and call history.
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
		{row.AiMeta, &primary.AIMeta}, {row.Pages, &primary.Pages}, {row.StudentSteps, &primary.StudentSteps},
		{row.StepScores, &primary.StepScores}, {row.PartResults, &primary.PartResults}, {row.AnswerRegions, &primary.AnswerRegions},
	} {
		if len(field.raw) > 0 {
			if err := json.Unmarshal(field.raw, field.dest); err != nil {
				return nil, err
			}
		}
	}
	primary.PositionWarning = ExtractResultPositionWarning(*primary)
	if len(primary.Pages) == 0 && primary.Page > 0 {
		primary.Pages = []int{primary.Page}
	}
	for _, audit := range []RecheckAuditRecord{
		{Status: RecheckAuditFailed}, {Status: RecheckAuditSkipped, Reason: "budget_exceeded"}, {Status: RecheckAuditSkipped, Reason: "provider_unavailable"},
	} {
		primary.Comment = strings.TrimSpace(strings.TrimSuffix(primary.Comment, incompleteRecheckMessage(audit)))
	}
	restoreLegacyHardGatesFromRow(primary, row)
	return primary, nil
}

func restoreLegacyHardGatesFromRow(target *GradedQuestion, row sqlcgen.QuestionResult) {
	if target == nil {
		return
	}
	c := target.Comment
	switch {
	case strings.Contains(c, "跨窗页码并集超过 40 页上限"):
		target.PageOverflowed = true
		target.HasIncompletePages = true
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "page_overflow")
	case strings.Contains(c, "模型标注页码(") || strings.Contains(c, "模型标注跨页页码("):
		target.HasIncompletePages = true
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "invalid_page_number")
	case strings.Contains(c, "未检测到第") && strings.Contains(c, "页答卷"):
		target.HasIncompletePages = true
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "missing_page")
	case strings.Contains(c, "同窗题号") && strings.Contains(c, "重复输出"):
		target.SameWindowDuplicateCount = max(1, target.SameWindowDuplicateCount)
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "same_window_duplicate")
	case strings.Contains(c, "不同批改窗口至少一方要求人工复核"):
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "cross_window_needs_review")
	case strings.Contains(c, "检测到模型同时返回母题与扁平小问"):
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "composite_flat_mixed")
	case strings.Contains(c, "但遗漏小问"):
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "missing_composite_parts")
	case strings.Contains(c, "未返回各小问明细"):
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "missing_part_results")
	case strings.Contains(c, "与标准满分") || (strings.Contains(c, "得分(") && strings.Contains(c, "异常")):
		target.HardGateReason = firstNonEmpty(target.HardGateReason, "score_bounds_mismatch")
	}
	if len(row.Recheck) > 2 && string(row.Recheck) != "null" {
		var prevRC QuestionRecheck
		if json.Unmarshal(row.Recheck, &prevRC) == nil && len(prevRC.Issues) > 0 && target.HardGateReason == "" {
			target.HardGateReason = "recheck_issues_flagged"
		}
	}
}

func applyStoredReviewEvidence(target *GradedQuestion, raw []byte) {
	if target == nil || len(raw) <= 2 || string(raw) == "null" {
		return
	}
	var wire struct {
		ReviewEvidence
		StoredHasIssues bool `json:"hasIssues"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return
	}
	ev := wire.ReviewEvidence
	ev.HasIssues = ev.HasIssues || wire.StoredHasIssues
	if hgr := strings.TrimSpace(ev.HardGateReason); hgr != "" {
		target.HardGateReason = hgr
		if hgr == "same_window_duplicate" && target.SameWindowDuplicateCount == 0 {
			target.SameWindowDuplicateCount = 1
		}
	}
	if ev.PrimaryNeedsReview {
		target.PrimaryStatus = "needs_review"
	}
	if ev.DecisionSource == "cohort_consensus" && target.HardGateReason == "" {
		target.HardGateReason = "cohort_consensus"
	}
	if ev.Reason == "missing_page" {
		target.HasIncompletePages = true
		if target.HardGateReason == "" {
			target.HardGateReason = "missing_page"
		}
	} else if r := strings.TrimSpace(ev.Reason); r != "" && target.HardGateReason == "" && target.PrimaryStatus != "needs_review" {
		target.HardGateReason = r
	} else if ev.HasIssues && target.HardGateReason == "" && target.PrimaryStatus != "needs_review" {
		target.HardGateReason = "stored_review_issues"
	}
	if qt := strings.TrimSpace(ev.QuestionToTeacher); qt != "" {
		if target.QuestionToTeacher == "" {
			target.QuestionToTeacher = qt
		} else if !strings.Contains(target.QuestionToTeacher, qt) {
			target.QuestionToTeacher = TruncateRunes(target.QuestionToTeacher+"；"+qt, 500)
		}
		if ev.DecisionSource != "cohort_consensus" && target.HardGateReason == "" {
			target.PrimaryStatus = "needs_review"
		}
	}
	if len(ev.Alternatives) > 0 && len(target.Alternatives) == 0 {
		target.Alternatives = ev.Alternatives
		if ev.DecisionSource != "cohort_consensus" && target.HardGateReason == "" {
			target.PrimaryStatus = "needs_review"
		}
	}
	if len(ev.FocusPartNos) > 0 {
		target.FocusPartNos = uniqueStrings(append(target.FocusPartNos, ev.FocusPartNos...))
	}
}
