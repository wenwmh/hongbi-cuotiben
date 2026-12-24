package grader

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
)

const (
	RecheckAuditNotRequested = "not_requested"
	RecheckAuditSkipped      = "skipped"
	RecheckAuditFailed       = "failed"
	RecheckAuditAgreed       = "agreed"
	RecheckAuditDisagreed    = "disagreed"
)

var errRecheckValidation = errors.New("recheck validation failed")

func wrapRecheckValidationErr(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{errRecheckValidation}, args...)...)
}

// RecheckAuditRecord captures the persisted outcome & sanitized reason of smart recheck (#99).
type RecheckAuditRecord struct {
	Status string `json:"status"`
	Reason string `json:"reason"`
}

// CompareRecheckStepScores compares primary vs recheck rubric step scores per stepId (falling back
// to normalized step name when stepId is empty). Even when total scores match (e.g. [2,0] vs [0,2]),
// any per-step score/maxScore/membership difference returns disagreed=true (#99).
func CompareRecheckStepScores(primary, recheck []StepScoreItem) (bool, []string) {
	if len(recheck) == 0 {
		return false, nil
	}
	if len(primary) == 0 {
		return true, []string{"复核给出了采分点明细而主审未提供"}
	}
	var diffs []string
	matchedRe := make([]bool, len(recheck))
	for _, p := range primary {
		idx := -1
		for j, r := range recheck {
			if matchedRe[j] {
				continue
			}
			if p.StepID != "" && r.StepID != "" {
				if p.StepID == r.StepID {
					idx = j
					break
				}
			} else if NormalizeRubricStep(p.Step) == NormalizeRubricStep(r.Step) {
				idx = j
				break
			}
		}
		label := firstNonEmpty(p.StepID, p.Step)
		if idx < 0 {
			diffs = append(diffs, fmt.Sprintf("%s: 主审 %g/%g 复核缺失", label, p.Score, p.MaxScore))
			continue
		}
		matchedRe[idx] = true
		r := recheck[idx]
		if math.Abs(p.Score-r.Score) > 0.001 || math.Abs(p.MaxScore-r.MaxScore) > 0.001 {
			diffs = append(diffs, fmt.Sprintf("%s: 主审 %g/%g vs 复核 %g/%g", label, p.Score, p.MaxScore, r.Score, r.MaxScore))
		}
	}
	for j, r := range recheck {
		if !matchedRe[j] {
			label := firstNonEmpty(r.StepID, r.Step)
			diffs = append(diffs, fmt.Sprintf("%s: 主审缺失 vs 复核 %g/%g", label, r.Score, r.MaxScore))
		}
	}
	return len(diffs) > 0, diffs
}

// SanitizeRecheckErrorReason maps an arbitrary recheck error to a fixed, PII/secret-free reason code (#99).
func SanitizeRecheckErrorReason(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, errRecheckValidation) {
		return "validation_error"
	}
	if errors.Is(err, ErrModelNotConfigured) {
		return "provider_unavailable"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	if errors.Is(err, context.Canceled) {
		return "canceled"
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "429") || strings.Contains(msg, "rate limit") || strings.Contains(msg, "too many requests"):
		return "rate_limited"
	case strings.Contains(msg, "timeout") || strings.Contains(msg, "deadline"):
		return "timeout"
	case strings.Contains(msg, "json") || strings.Contains(msg, "不合法") || strings.Contains(msg, "必须") || strings.Contains(msg, "不一致"):
		return "validation_error"
	default:
		return "upstream_error"
	}
}

func validateRecheckPartResults(rawParts []rawAIPartResult, parentVerdict string, parentScore *float64, expectedMax float64, std *StandardItem) ([]GradedPartResult, error) {
	if len(rawParts) == 0 {
		return nil, nil
	}
	if parentScore == nil || parentVerdict == "review" {
		return nil, errors.New("复核总分为 null（待人工判分）时 part_results 必须留空数组 []")
	}
	converted := convertRawPartResults(rawParts)
	stdByID := make(map[string]StandardPartItem)
	stdByNorm := make(map[string]StandardPartItem)
	if std != nil {
		for _, sp := range std.Parts {
			if sp.ID != "" {
				stdByID[sp.ID] = sp
			}
			stdByNorm[NormalizeQuestionNo(sp.PartNo)] = sp
		}
	}
	seen := make(map[string]bool, len(converted))
	normed := make([]GradedPartResult, 0, len(converted))
	for i, pr := range converted {
		if strings.TrimSpace(pr.PartNo) == "" {
			return nil, fmt.Errorf("复核第 %d 个小问缺少 partNo", i+1)
		}
		nk := NormalizeQuestionNo(pr.PartNo)
		if seen[nk] {
			return nil, fmt.Errorf("复核小问 %s 重复", pr.PartNo)
		}
		seen[nk] = true
		if std != nil && len(std.Parts) > 0 {
			var sp StandardPartItem
			var ok bool
			if pr.PartID != "" {
				sp, ok = stdByID[pr.PartID]
			}
			if !ok {
				sp, ok = stdByNorm[nk]
			}
			if !ok {
				return nil, fmt.Errorf("复核包含未定义的标准小问 %s", pr.PartNo)
			}
			if !SameScore(pr.MaxScore, sp.MaxScore) {
				return nil, fmt.Errorf("复核小问 %s 满分(%g)必须等于标准分值(%g)", sp.PartNo, pr.MaxScore, sp.MaxScore)
			}
			if sp.ID != "" {
				pr.PartID = sp.ID
			}
			pr.PartNo = sp.PartNo
		}
		normed = append(normed, pr)
	}
	if std != nil && len(std.Parts) > 0 && len(normed) != len(std.Parts) {
		return nil, fmt.Errorf("复核小问数量(%d)必须完整覆盖全部 %d 个标准小问", len(normed), len(std.Parts))
	}
	if violations := ValidateCompositePartResultsInvariant(parentVerdict, parentScore, expectedMax, normed); len(violations) > 0 {
		return nil, errors.New(violations[0].Message)
	}
	return normed, nil
}

func persistRecheckAuditTx(ctx context.Context, tx pgx.Tx, resultID string, audit RecheckAuditRecord, partResults []GradedPartResult) error {
	if audit.Status == "" {
		audit.Status = RecheckAuditNotRequested
	}
	var reasonPtr *string
	if strings.TrimSpace(audit.Reason) != "" {
		r := TruncateRunes(strings.TrimSpace(audit.Reason), 120)
		reasonPtr = &r
	}
	var partsParam any
	if len(partResults) > 0 {
		partsParam = mustMarshalNoEscape(partResults)
	}
	_, err := tx.Exec(ctx,
		`UPDATE question_results SET recheck_status = $2, recheck_reason = $3, recheck_part_results = $4 WHERE id = $1`,
		resultID, audit.Status, reasonPtr, partsParam,
	)
	return err
}

func persistSubmissionAnomaliesTx(ctx context.Context, tx pgx.Tx, subID string, anomalies []GradingAnomaly) error {
	if len(anomalies) == 0 {
		_, err := tx.Exec(ctx, `UPDATE submissions SET grading_anomalies = NULL WHERE id = $1`, subID)
		return err
	}
	_, err := tx.Exec(ctx,
		`UPDATE submissions SET grading_anomalies = $2::jsonb WHERE id = $1`,
		subID, mustMarshalNoEscape(anomalies),
	)
	return err
}
