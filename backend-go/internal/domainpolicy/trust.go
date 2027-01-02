package domainpolicy

import (
	"bytes"
	"crypto/md5" // #nosec G501 -- non-cryptographic SVG review hash matching PostgreSQL md5(figure_svg)
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var unresolvedWarningMarkers = []string{
	"冲突待核",
	"未经数值沙箱验证",
	"未经沙箱验证",
}

type partWarningFields struct {
	AnalysisLatex string `json:"analysisLatex"`
	AnswerLatex   string `json:"answerLatex"`
}

// QuestionTrustInput aggregates structured DB columns and raw analysis/parts
// fields to determine whether a question's answer/analysis is unverified AI output.
type QuestionTrustInput struct {
	PoolStatus        string
	AnswerSource      string
	HasAnswerConflict bool
	MathWitnessStatus string
	IsPlaceholderStem bool
	AnalysisLatex     string
	PartsJSON         []byte
}

// FindUnresolvedAnalysisWarning scans top-level analysisLatex and composite
// parts[*].{analysisLatex, answerLatex} for unresolved conflict or sandbox markers.
// Returns the first matched marker string, or "" when clean.
func FindUnresolvedAnalysisWarning(analysisLatex string, partsJSON []byte) string {
	parts, rawFallback := parseWarningParts(partsJSON)
	for _, marker := range unresolvedWarningMarkers {
		if hasWarningMarker(analysisLatex, parts, rawFallback, marker) {
			return marker
		}
	}
	return ""
}

// HasUnresolvedWarning reports whether FindUnresolvedAnalysisWarning finds any marker.
func HasUnresolvedWarning(analysisLatex string, partsJSON []byte) bool {
	return FindUnresolvedAnalysisWarning(analysisLatex, partsJSON) != ""
}

func parseWarningParts(partsJSON []byte) ([]partWarningFields, string) {
	trimmed := bytes.TrimSpace(partsJSON)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("[]")) {
		return nil, ""
	}
	var parts []partWarningFields
	if err := json.Unmarshal(trimmed, &parts); err != nil {
		return nil, string(trimmed)
	}
	return parts, ""
}

func hasWarningMarker(analysisLatex string, parts []partWarningFields, rawFallback, marker string) bool {
	if strings.Contains(analysisLatex, marker) {
		return true
	}
	if rawFallback != "" && strings.Contains(rawFallback, marker) {
		return true
	}
	for _, p := range parts {
		if strings.Contains(p.AnalysisLatex, marker) || strings.Contains(p.AnswerLatex, marker) {
			return true
		}
	}
	return false
}

// PendingVectorReview reports whether a non-empty SVG diagram has not yet been
// matched by reviewed_svg_hash == md5(figure_svg).
func PendingVectorReview(figureKind, figureSvg string, reviewedSvgHash *string) bool {
	_ = figureKind
	if strings.TrimSpace(figureSvg) == "" {
		return false
	}
	if reviewedSvgHash == nil {
		return true
	}
	want := md5Hex(figureSvg)
	return !strings.EqualFold(strings.TrimSpace(*reviewedSvgHash), want)
}

func md5Hex(s string) string {
	sum := md5.Sum([]byte(s)) // #nosec G401 -- non-cryptographic SVG review hash matching PostgreSQL md5(figure_svg)
	return hex.EncodeToString(sum[:])
}

// IsUnverifiedAIQuestion evaluates both structured 0036 trust columns and text markers
// to decide whether a question's answer, analysis, and rubric must be treated as untrusted.
func IsUnverifiedAIQuestion(in QuestionTrustInput) bool {
	if in.HasAnswerConflict || in.IsPlaceholderStem {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(in.MathWitnessStatus)) {
	case "unverified", "falsified":
		return true
	}
	if HasUnresolvedWarning(in.AnalysisLatex, in.PartsJSON) {
		return true
	}
	src := strings.ToLower(strings.TrimSpace(in.AnswerSource))
	if src == "ai_generated" || src == "ai_unverified" {
		return true
	}
	st := strings.ToLower(strings.TrimSpace(in.PoolStatus))
	if st != "" && st != "verified" && src != "official" && src != "teacher" {
		return true
	}
	return false
}

// IsSettledResult reports whether a question grading result is finalized and ready
// for statistics, student release, mistake sync, or remediation assembly.
func IsSettledResult(status, verdict, questionNo string, score *float64, reviewHold []byte) bool {
	if strings.TrimSpace(status) != "ok" || score == nil {
		return false
	}
	if math.IsNaN(*score) || math.IsInf(*score, 0) {
		return false
	}
	switch strings.TrimSpace(verdict) {
	case "correct", "wrong", "partial", "blank":
	default:
		return false
	}
	if qno.IsPlaceholderQuestionNo(questionNo) {
		return false
	}
	return isEmptyReviewHold(reviewHold)
}

func isEmptyReviewHold(raw []byte) bool {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == `""` {
		return true
	}
	if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && len(obj) == 0 {
			return true
		}
	}
	return false
}
