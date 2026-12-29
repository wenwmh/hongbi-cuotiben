package grading

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

type ReviewCandidate struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	grader.ReadingOption
}

type ReviewProjection struct {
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
	} else if rc.Status == "" || rc.Status == "agreed" {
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
	if reason == "reading_diff" && (derefStr(a.Reason) == "unlocated_missed" || strings.Contains(v.Comment, "AI 漏判本题")) {
		v.ReviewPrompt = "AI 漏判本题，请对照答卷核对作答。"
	}
	if rc.Status != "pending" || reason == "missing_page" || v.Score == nil || rc.Score == nil ||
		!grader.SameScore(rc.MaxScore, v.MaxScore) {
		return
	}
	parts := parsePartResults(v.PartResults)
	recheckParts := parsePartResults(a.PartResults)
	if len(parts) != len(recheckParts) ||
		len(grader.ValidateCompositePartResultsInvariant(v.Verdict, v.Score, v.MaxScore, parts)) > 0 ||
		len(grader.ValidateCompositePartResultsInvariant(rc.Verdict, rc.Score, v.MaxScore, recheckParts)) > 0 {
		return
	}
	// Adopting a different distribution changes the saved feedback even at equal totals.
	stepDiff, _ := grader.CompareRecheckStepScores(reviewSteps(v.StepScores), reviewSteps(rc.StepScores))
	detailDiff := len(v.StepScores) != len(rc.StepScores) || stepDiff || grader.HavePartResultsDisagreement(parts, recheckParts)
	add := func(key, label string, option grader.ReadingOption) {
		for _, prior := range v.ReviewCandidates {
			if key == "alternate" && detailDiff {
				continue
			}
			if prior.Outcome == option.Outcome && grader.SameScore(*prior.EarnedScore, *option.EarnedScore) {
				return
			}
		}
		v.ReviewCandidates = append(v.ReviewCandidates, ReviewCandidate{key, label, option})
	}
	add("primary", "采纳初审", grader.ReadingOption{Reading: v.PrimaryReading, Outcome: v.Verdict, EarnedScore: v.Score, Rationale: grader.TruncateRunes(v.Comment, 500)})
	add("alternate", "采纳复核", grader.ReadingOption{Reading: v.RecheckReading, Outcome: rc.Verdict, EarnedScore: rc.Score, Rationale: grader.TruncateRunes(rc.Comment, 500)})
	for i, option := range e.Alternatives {
		if i >= 2 || len(parts) > 0 || len(v.StepScores) > 0 || len(rc.StepScores) > 0 {
			break
		}
		if option.EarnedScore != nil && grader.ValidateScoreVerdictInvariant(option.Outcome, option.EarnedScore, v.MaxScore) == nil {
			add(fmt.Sprintf("alternate_%d", i+2), fmt.Sprintf("其他读法 %d", i+1), option)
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
