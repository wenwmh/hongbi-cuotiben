package grading

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

type ReviewCandidate = grader.ReviewCandidate

type ReviewProjection struct {
	IntentSummary    string            `json:"intentSummary,omitempty"`
	DecisionSource   string            `json:"decisionSource,omitempty"`
	ReviewState      string            `json:"reviewState,omitempty"`
	ReviewReasonCode string            `json:"reviewReasonCode,omitempty"`
	ReviewPrompt     string            `json:"reviewPrompt,omitempty"`
	PrimaryReading   string            `json:"primaryReading"`
	RecheckReading   string            `json:"recheckReading"`
	ReviewCandidates []ReviewCandidate `json:"reviewCandidates"`
}

var reviewPrompts = map[string]string{
	"reading_diff":      "对照原卷，学生最后写的是什么？",
	"step_score":        "这一步符合采分标准吗？",
	"composite_part":    "各小问分别应得多少分？",
	"stroke_annotation": "涂改后，学生保留的是哪一笔？",
	"missing_page":      "这道题的作答页齐全吗？",
}

func reviewSteps(steps []StepScoreItem) []grader.StepScoreItem {
	out := make([]grader.StepScoreItem, len(steps))
	for i, step := range steps {
		out[i] = grader.StepScoreItem(step)
	}
	return out
}

func (v *QuestionResultView) applyAudit(a recheckAuditState) {
	v.RecheckStatus, v.RecheckReason = a.Status, a.Reason
	if !isNullJSON(a.PartResults) {
		v.RecheckPartResults = a.PartResults
	}
	var rc QuestionRecheck
	_ = json.Unmarshal(v.Recheck, &rc)
	var e grader.ReviewEvidence
	_ = json.Unmarshal(a.Evidence, &e)
	v.IntentSummary, v.DecisionSource = e.IntentSummary, e.DecisionSource
	v.PrimaryReading = v.StudentAnswerLatex
	if strings.TrimSpace(e.Primary) != "" {
		v.PrimaryReading = e.Primary
	}
	v.RecheckReading = e.Reading
	v.ReviewCandidates = []ReviewCandidate{}
	v.ReviewState = "resolved"
	if v.Status != "ok" || v.Score == nil || v.Verdict == "review" || a.Hold != nil || rc.Status == "pending" {
		v.ReviewState = "pending"
		if a.Hold != nil {
			v.ReviewState = *a.Hold
		}
	} else {
		return
	}

	reason := e.Reason
	if reviewPrompts[reason] == "" {
		switch derefStr(a.Reason) {
		case "incomplete_pages", "pages_unavailable":
			reason = "missing_page"
		case "rubric_step_mismatch":
			reason = "step_score"
		case "composite_part_mismatch":
			reason = "composite_part"
		default:
			reason = "reading_diff"
			if len(parsePartResults(v.PartResults)) > 0 {
				reason = "composite_part"
			} else if len(v.StepScores) > 0 {
				reason = "step_score"
			}
		}
	}
	if v.ReviewState == "retake_requested" {
		reason = "missing_page"
	}
	v.ReviewReasonCode, v.ReviewPrompt = reason, reviewPrompts[reason]
	if reason == "missing_page" {
		if e.QuestionToTeacher != "" {
			v.ReviewPrompt = e.QuestionToTeacher
		}
		return
	}
	if derefStr(a.Reason) == "unlocated_missed" || strings.Contains(v.Comment, "AI 漏判本题") {
		v.ReviewPrompt = "AI 漏判本题，请对照答卷核对作答。"
		return
	}
	if v.Status == "regrading" || a.Hold != nil {
		return
	}
	primary := grader.ReadingOption{Reading: v.PrimaryReading, Outcome: v.Verdict, EarnedScore: v.Score, Rationale: v.Comment,
		StepScores: reviewSteps(v.StepScores), PartScores: parsePartResults(v.PartResults)}
	if len(e.Parts) == 0 && len(primary.PartScores) == 0 {
		v.RecheckPartResults = nil
	}
	blind := grader.ReadingOption{}
	if rc.Status == "pending" && grader.SameScore(rc.MaxScore, v.MaxScore) {
		blindParts := parsePartResults(a.PartResults)
		if len(e.Parts) == 0 && len(primary.PartScores) == 0 {
			blindParts = nil
		}
		blind = grader.ReadingOption{Reading: v.RecheckReading, Outcome: rc.Verdict, EarnedScore: rc.Score, Rationale: rc.Comment,
			StepScores: reviewSteps(rc.StepScores), PartScores: blindParts}
	}
	e.HasIssues = len(rc.Issues) > 0 || derefStr(a.Reason) == "recheck_issues_flagged"
	v.ReviewCandidates = grader.BuildReviewCandidates(v.MaxScore, primary, blind, e)
	v.ReviewPrompt = grader.DisputeQuestion(primary, blind, e.QuestionToTeacher, v.ReviewPrompt)
	if v.ReviewPrompt == reviewPrompts[reason] && len(rc.Issues) > 0 {
		v.ReviewPrompt = "请对照原卷核实：" + rc.Issues[0]
	}
	if v.IntentSummary == "" && len(v.StudentSteps) > 0 {
		cleaned := make([]string, 0, len(v.StudentSteps))
		for _, step := range v.StudentSteps {
			s := strings.TrimSpace(strings.TrimRight(strings.TrimSpace(step), "；;"))
			if s != "" {
				cleaned = append(cleaned, s)
			}
		}
		if len(cleaned) > 0 {
			v.IntentSummary = "学生的解题过程：\n" + strings.Join(cleaned, "\n")
		}
	}
}

func (r resolveRecheckReq) command() (string, error) {
	if r.CandidateKey == "" && r.Action == "" {
		if choice, ok := normalizeRecheckChoice(r.Choice); ok {
			return choice, nil
		}
		return "", errBadRequest("请选择复核操作")
	}
	if r.ExpectedUpdatedAt == nil || r.Choice != "" || r.Score != nil || r.Verdict != nil || r.PartResults != nil ||
		r.Comment != nil || len(r.ErrorTag) > 0 || (r.CandidateKey != "" && r.Action != "") {
		return "", errBadRequest("请提交当前版本和一个操作")
	}
	if r.CandidateKey != "" {
		return "candidate", nil
	}
	switch r.Action {
	case "defer", "request-retake", "resume":
		return r.Action, nil
	default:
		return "", errBadRequest("未知复核操作")
	}
}
