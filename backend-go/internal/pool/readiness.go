package pool

import (
	"bytes"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func nonEmptyJSONArray(raw []byte) []byte {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return []byte("[]")
	}
	return t
}

func normalizeMathWitnessStatus(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "verified", "unverified", "falsified", "not_applicable":
		return strings.ToLower(strings.TrimSpace(s))
	default:
		return "not_applicable"
	}
}

func computePoolQuestionReadiness(in domainpolicy.QuestionReadinessInput) *domainpolicy.QuestionReadiness {
	r := domainpolicy.ComputeQuestionReadiness(in)
	if domainpolicy.PendingVectorReview(in.FigureKind, in.FigureSvg, in.ReviewedSvgHash) {
		r.CanVerify = false
		r.CanAssemble = false
		r.Blockers = append(r.Blockers, domainpolicy.ReadinessBlocker{
			Code:    domainpolicy.BlockerFigureUnready,
			Message: "矢量配图尚未人工审校确认，请先审校矢量图后再审定入库",
		})
	}
	return &r
}

type patchTrustState struct {
	hasAnswerConflict bool
	mathWitnessStatus string
	isPlaceholderStem bool
	pendingVector     bool
}

func resolvePatchTrustState(
	live sqlcgen.LockQuestionByIDRow,
	patch *parsedUpdateQuestion,
	norm normalizedQuestionContent,
	nextAna, nextAnsSrc, nextFigKind string,
) patchTrustState {
	hasConflict := live.HasAnswerConflict
	mw := normalizeMathWitnessStatus(live.MathWitnessStatus)

	editedAnswerOrAnalysis := patch.HasAnswerLatex || patch.HasAnalysisLatex || patch.HasParts
	cleanAnalysis := findUnresolvedAnalysisWarning(nextAna, norm.Parts) == ""
	if editedAnswerOrAnalysis && cleanAnalysis && (nextAnsSrc == "teacher" || nextAnsSrc == "official") {
		hasConflict = false
		if mw == "unverified" || mw == "falsified" {
			mw = "not_applicable"
		}
	}

	pendingVec := false
	if norm.FigureSvg != nil && strings.TrimSpace(*norm.FigureSvg) != "" {
		if patch.VectorReviewed != nil {
			pendingVec = !*patch.VectorReviewed
		} else if !patch.HasFigureSvg || derefStr(norm.FigureSvg) == derefStr(live.FigureSvg) {
			pendingVec = domainpolicy.PendingVectorReview(nextFigKind, derefStr(live.FigureSvg), live.ReviewedSvgHash)
		} else {
			pendingVec = true
		}
	}

	isPlaceholder := domainpolicy.HasPlaceholderStem(norm.StemLatex, "", marshalJSONArray(norm.Parts))
	return patchTrustState{
		hasAnswerConflict: hasConflict,
		mathWitnessStatus: mw,
		isPlaceholderStem: isPlaceholder,
		pendingVector:     pendingVec,
	}
}
