package papers

import (
	"bytes"
	"crypto/md5" // #nosec G501 -- matches PostgreSQL md5(figure_svg) review hash
	"encoding/hex"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func md5HexPtr(s *string) *string {
	if s == nil || strings.TrimSpace(*s) == "" {
		return nil
	}
	sum := md5.Sum([]byte(*s)) // #nosec G401 -- matches PostgreSQL md5(figure_svg) review hash
	h := hex.EncodeToString(sum[:])
	return &h
}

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

func computePaperQuestionReadiness(in domainpolicy.QuestionReadinessInput) *domainpolicy.QuestionReadiness {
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

func attachPaperQuestionReadiness(
	v *PaperQuestionView,
	reviewedSvgHash *string,
	hasAnswerConflict bool,
	mathWitnessStatus string,
	isPlaceholder bool,
) {
	if v == nil {
		return
	}
	figProb := paperQuestionFigureProblem(
		v.FigureKind, v.StemLatex, v.OptionLayout,
		v.FigureImageKey, v.FigureSvg, v.FigureTikz,
		hasNonNullJSON(v.DiagramSpec), v.StructuredOptions, v.Parts,
	)
	v.Readiness = computePaperQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:            v.PoolStatus,
		AnswerSource:          v.AnswerSource,
		StemLatex:             v.StemLatex,
		DisplayNo:             v.No,
		AnalysisLatex:         v.AnalysisLatex,
		PartsJSON:             mustJSON(nonNilParts(v.Parts)),
		StructuredOptionsJSON: mustJSON(v.StructuredOptions),
		FigureKind:            v.FigureKind,
		FigureSvg:             derefStr(v.FigureSvg),
		FigureImageKey:        derefStr(v.FigureImageKey),
		ReviewedSvgHash:       reviewedSvgHash,
		FigureProblem:         figProb,
		HasAnswerConflict:     hasAnswerConflict,
		MathWitnessStatus:     mathWitnessStatus,
		IsPlaceholderStem:     isPlaceholder,
	})
}

type editedTrustFields struct {
	difficulty        *string
	assessmentSource  *string
	reviewedSvgHash   *string
	hasAnswerConflict bool
	mathWitnessStatus string
	isPlaceholderStem bool
	mergeDiagnostics  []byte
}

func resolveEditedTrustFields(
	in editPrepInput,
	old sqlcgen.LockPaperQuestionsByIDsRow,
	livePoolQ *sqlcgen.LockQuestionsByIDsRow,
	normStem, nextNo, nextAna, nextAnsSrc string,
	cleanSvg *string,
	nextPoolParts []QuestionPart,
) editedTrustFields {
	diff := old.Difficulty
	assess := old.AssessmentSource
	revHash := old.ReviewedSvgHash
	baseSvg := old.FigureSvg
	hasConflict := old.HasAnswerConflict
	mw := normalizeMathWitnessStatus(old.MathWitnessStatus)
	diag := nonEmptyJSONArray(old.MergeDiagnostics)
	if livePoolQ != nil {
		diff = livePoolQ.Difficulty
		assess = livePoolQ.AssessmentSource
		revHash = livePoolQ.ReviewedSvgHash
		baseSvg = livePoolQ.FigureSvg
		hasConflict = livePoolQ.HasAnswerConflict
		mw = normalizeMathWitnessStatus(livePoolQ.MathWitnessStatus)
		diag = nonEmptyJSONArray(livePoolQ.MergeDiagnostics)
	}

	if in.setSvg {
		if cleanSvg == nil {
			revHash = nil
		} else if in.req.VectorReviewed != nil && !*in.req.VectorReviewed {
			revHash = nil
		} else {
			revHash = md5HexPtr(cleanSvg)
		}
	} else if in.req.VectorReviewed != nil {
		if *in.req.VectorReviewed {
			revHash = md5HexPtr(cleanSvg)
		} else {
			revHash = nil
		}
	} else if derefStr(cleanSvg) != derefStr(baseSvg) {
		if cleanSvg != nil && baseSvg != nil && !domainpolicy.PendingVectorReview("", *baseSvg, revHash) {
			revHash = md5HexPtr(cleanSvg)
		} else {
			revHash = nil
		}
	}

	editedAnswerOrAnalysis := in.req.AnswerLatex != nil || in.req.AnalysisLatex != nil || in.req.Parts != nil
	cleanAnalysis := findUnresolvedAnalysisWarning(nextAna, nextPoolParts) == ""
	if editedAnswerOrAnalysis && cleanAnalysis && (nextAnsSrc == "teacher" || nextAnsSrc == "official") {
		hasConflict = false
		if mw == "unverified" || mw == "falsified" {
			mw = "not_applicable"
		}
	}

	isPlaceholder := domainpolicy.HasPlaceholderStem(normStem, nextNo, mustJSON(nonNilParts(nextPoolParts)))
	return editedTrustFields{
		difficulty:        diff,
		assessmentSource:  assess,
		reviewedSvgHash:   revHash,
		hasAnswerConflict: hasConflict,
		mathWitnessStatus: mw,
		isPlaceholderStem: isPlaceholder,
		mergeDiagnostics:  diag,
	}
}

func mergeDiagnosticsJSON(picked []sqlcgen.ListPaperQuestionsByPaperIDRow) []byte {
	var all []json.RawMessage
	for _, q := range picked {
		t := bytes.TrimSpace(q.MergeDiagnostics)
		if len(t) == 0 || bytes.Equal(t, []byte("null")) || bytes.Equal(t, []byte("[]")) {
			continue
		}
		var items []json.RawMessage
		if json.Unmarshal(t, &items) == nil && len(items) > 0 {
			all = append(all, items...)
		}
	}
	if len(all) == 0 {
		return []byte("[]")
	}
	return mustJSON(all)
}
