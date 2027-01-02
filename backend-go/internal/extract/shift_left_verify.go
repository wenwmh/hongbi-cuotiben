package extract

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"golang.org/x/text/unicode/norm"
)

const (
	scoreConservationEps     = 1e-3
	shiftLeftWitnessMaxCalls = 25
	shiftLeftWitnessPerCall  = 2 * time.Second
	shiftLeftWitnessTotal    = 12 * time.Second
)

// MergeDiagnostic records a structured extraction/merge or shift-left verification diagnostic
// persisted in questions.merge_diagnostics instead of polluting questions.analysis_latex.
type MergeDiagnostic struct {
	Scope     string `json:"scope"`
	Kind      string `json:"kind,omitempty"`
	Kept      string `json:"kept,omitempty"`
	Candidate string `json:"candidate,omitempty"`
	Pages     []int  `json:"pages,omitempty"`
	Detail    string `json:"detail,omitempty"`
}

func marshalMergeDiagnostics(diags []MergeDiagnostic) []byte {
	if len(diags) == 0 {
		return []byte("[]")
	}
	b, err := json.Marshal(diags)
	if err != nil {
		return []byte("[]")
	}
	return b
}

func normalizeMathWitnessStatus(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "verified", "unverified", "falsified", "not_applicable":
		return strings.ToLower(strings.TrimSpace(s))
	default:
		return "not_applicable"
	}
}

func partDiagScope(partNo string) string {
	n := strings.TrimSpace(partNo)
	if n == "" {
		return "part"
	}
	if strings.HasPrefix(n, "(") && strings.HasSuffix(n, ")") {
		return "part" + n
	}
	return "part(" + n + ")"
}

func roundScore2(v float64) float64 {
	return math.Round(v*100) / 100
}

func reconcileRubricMaps(rubric []map[string]any, target float64, scope string, diags *[]MergeDiagnostic) []map[string]any {
	if len(rubric) == 0 || target <= 0 {
		return rubric
	}
	var sum float64
	pts := make([]float64, len(rubric))
	for i, item := range rubric {
		v := extractFinitePoints(item["points"])
		if v < 0 {
			v = 0
		}
		pts[i] = v
		sum += v
	}
	if math.Abs(sum-target) <= scoreConservationEps {
		return rubric
	}
	out := make([]map[string]any, len(rubric))
	var acc float64
	lastIdx := len(rubric) - 1
	for i, item := range rubric {
		cp := make(map[string]any, len(item))
		for k, v := range item {
			cp[k] = v
		}
		var scaled float64
		if i == lastIdx {
			scaled = roundScore2(max(0.0, target-acc))
		} else if sum > 0 {
			scaled = roundScore2(pts[i] * target / sum)
			acc += scaled
		} else {
			scaled = roundScore2(target / float64(len(rubric)))
			acc += scaled
		}
		cp["points"] = scaled
		out[i] = cp
	}
	*diags = append(*diags, MergeDiagnostic{
		Scope:     scope,
		Kind:      "rubric_points_reconciled",
		Kept:      fmt.Sprintf("%.2f", roundScore2(target)),
		Candidate: fmt.Sprintf("%.2f", roundScore2(sum)),
		Detail:    "采分点之和与题目满分不一致，已按比例归一守恒",
	})
	return out
}

func extractFinitePoints(v any) float64 {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0
		}
		return x
	case int:
		return float64(x)
	case json.Number:
		f, err := x.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0
		}
		return f
	default:
		return 0
	}
}

func reconcilePartsAndParentScore(maxScore *float64, parts []figures.QuestionPart, diags *[]MergeDiagnostic) {
	if len(parts) == 0 {
		return
	}
	var partsSum float64
	for i := range parts {
		if parts[i].MaxScore > 0 {
			partsSum += parts[i].MaxScore
			if len(parts[i].Rubric) > 0 {
				var items []map[string]any
				if json.Unmarshal(parts[i].Rubric, &items) == nil && len(items) > 0 {
					reconciled := reconcileRubricMaps(items, parts[i].MaxScore, partDiagScope(parts[i].PartNo)+".rubric", diags)
					if b, err := json.Marshal(reconciled); err == nil {
						parts[i].Rubric = b
					}
				}
			}
		}
	}
	if partsSum > 0 {
		if *maxScore == 0 {
			*maxScore = roundScore2(partsSum)
		} else if math.Abs(partsSum-*maxScore) > scoreConservationEps {
			oldMax := *maxScore
			*maxScore = roundScore2(partsSum)
			*diags = append(*diags, MergeDiagnostic{
				Scope:     "score",
				Kind:      "composite_score_reconciled",
				Kept:      fmt.Sprintf("%.2f", *maxScore),
				Candidate: fmt.Sprintf("%.2f", roundScore2(oldMax)),
				Detail:    "复合题母题分值与小问分值之和不一致，已按小问之和修正",
			})
		}
	}
}

// ReconcileExtractedScoreConservation enforces parent/parts and rubric score conservation
// at extraction time, recording any discrepancy in row.MergeDiagnostics.
func ReconcileExtractedScoreConservation(row *ExtractedQuestionRow) {
	if row == nil {
		return
	}
	reconcilePartsAndParentScore(&row.MaxScore, row.Parts, &row.MergeDiagnostics)
	if len(row.Rubric) > 0 && row.MaxScore > 0 {
		row.Rubric = reconcileRubricMaps(row.Rubric, row.MaxScore, "rubric", &row.MergeDiagnostics)
	}
}

// ReconcileDocxScoreConservation enforces parent/parts and rubric score conservation
// for DOCX-imported questions.
func ReconcileDocxScoreConservation(pq *PreparedDocxQuestion) {
	if pq == nil {
		return
	}
	reconcilePartsAndParentScore(&pq.MaxScore, pq.Parts, &pq.MergeDiagnostics)
	if len(pq.Rubric) > 0 && pq.MaxScore > 0 {
		var items []map[string]any
		if json.Unmarshal(pq.Rubric, &items) == nil && len(items) > 0 {
			reconciled := reconcileRubricMaps(items, pq.MaxScore, "rubric", &pq.MergeDiagnostics)
			if b, err := json.Marshal(reconciled); err == nil {
				pq.Rubric = b
			}
		}
	}
}

var reChoiceAnswerClean = regexp.MustCompile(`[\s$()（）【】\[\].,，。、;；:：'"“”‘’]+`)

func isValidChoiceAnswer(ans string, opts []figures.StructuredOption) bool {
	cleaned := strings.ToUpper(reChoiceAnswerClean.ReplaceAllString(norm.NFKC.String(strings.TrimSpace(ans)), ""))
	if cleaned == "" || len(cleaned) > 8 {
		return false
	}
	allowed := map[rune]bool{'A': true, 'B': true, 'C': true, 'D': true}
	if len(opts) > 0 {
		allowed = make(map[rune]bool, len(opts))
		for _, o := range opts {
			k := strings.ToUpper(strings.TrimSpace(o.Key))
			if len(k) == 1 && k[0] >= 'A' && k[0] <= 'H' {
				allowed[rune(k[0])] = true
			}
		}
		if len(allowed) == 0 {
			allowed = map[rune]bool{'A': true, 'B': true, 'C': true, 'D': true}
		}
	}
	seen := make(map[rune]bool, len(cleaned))
	for _, r := range cleaned {
		if !allowed[r] || seen[r] {
			return false
		}
		seen[r] = true
	}
	return true
}

func checkAIChoiceSelfConsistency(
	kind, answerSource, answerLatex string,
	opts []figures.StructuredOption,
	parts []figures.QuestionPart,
	conflict *bool,
	diags *[]MergeDiagnostic,
) {
	if strings.TrimSpace(answerSource) != "ai_generated" {
		return
	}
	if len(parts) == 0 {
		if kind == "choice" && !isValidChoiceAnswer(answerLatex, opts) {
			*conflict = true
			*diags = append(*diags, MergeDiagnostic{
				Scope:  "stem",
				Kind:   "invalid_choice_answer",
				Kept:   truncateErrMsg(strings.TrimSpace(answerLatex), 80),
				Detail: "AI 生成的选择题答案缺失或非合法选项字母",
			})
		}
		return
	}
	for _, p := range parts {
		if p.Kind == "choice" && !isValidChoiceAnswer(p.AnswerLatex, p.StructuredOptions) {
			*conflict = true
			*diags = append(*diags, MergeDiagnostic{
				Scope:  partDiagScope(p.PartNo),
				Kind:   "invalid_choice_answer",
				Kept:   truncateErrMsg(strings.TrimSpace(p.AnswerLatex), 80),
				Detail: "AI 生成的选择小问答案缺失或非合法选项字母",
			})
		}
	}
}

func shouldCheckShortMathConsistency(kind, answerSource, answerLatex, analysisLatex string, hasParts bool) bool {
	if strings.TrimSpace(answerSource) != "ai_generated" || hasParts {
		return false
	}
	if kind == "choice" || kind == "boolean" {
		return false
	}
	ans := strings.TrimSpace(answerLatex)
	ana := strings.TrimSpace(analysisLatex)
	if ans == "" || ana == "" || len([]rune(ans)) > 48 || isNarrativeOrProofAnswer(ans) {
		return false
	}
	return true
}

func runSingleMathWitnessCheck(
	ctx context.Context,
	py *pytools.Client,
	ans, ana string,
	conflict *bool,
	mwStatus *string,
	diags *[]MergeDiagnostic,
) {
	if py == nil || ctx.Err() != nil {
		return
	}
	cCtx, cancel := context.WithTimeout(ctx, shiftLeftWitnessPerCall)
	defer cancel()
	res, err := agent.VerifyAnswerSelfConsistency(cCtx, py, ans, ana)
	if err != nil || res == nil || res.Consistent == nil {
		return
	}
	if !*res.Consistent {
		*mwStatus = "falsified"
		*conflict = true
		*diags = append(*diags, MergeDiagnostic{
			Scope:  "stem",
			Kind:   "math_self_consistency_falsified",
			Kept:   truncateErrMsg(strings.TrimSpace(ans), 120),
			Detail: truncateErrMsg(strings.TrimSpace(res.Reason), 200),
		})
	} else if *mwStatus == "" || *mwStatus == "not_applicable" {
		*mwStatus = "verified"
	}
}

// VerifyExtractedQuestionsShiftLeft applies score conservation, AI choice validation,
// and bounded short-math self-consistency verification before DB persistence.
func VerifyExtractedQuestionsShiftLeft(ctx context.Context, py *pytools.Client, rows []ExtractedQuestionRow) {
	totalCtx, cancel := context.WithTimeout(ctx, shiftLeftWitnessTotal)
	defer cancel()
	calls := 0
	for i := range rows {
		r := &rows[i]
		ReconcileExtractedScoreConservation(r)
		checkAIChoiceSelfConsistency(r.Kind, r.AnswerSource, r.AnswerLatex, r.StructuredOptions, r.Parts, &r.AnswerConflict, &r.MergeDiagnostics)
		if py != nil && calls < shiftLeftWitnessMaxCalls && !r.AnswerConflict &&
			shouldCheckShortMathConsistency(r.Kind, r.AnswerSource, r.AnswerLatex, r.AnalysisLatex, len(r.Parts) > 0) {
			calls++
			runSingleMathWitnessCheck(totalCtx, py, r.AnswerLatex, r.AnalysisLatex, &r.AnswerConflict, &r.MathWitnessStatus, &r.MergeDiagnostics)
		}
	}
}

// VerifyDocxQuestionsShiftLeft applies score conservation, AI choice validation,
// and bounded short-math self-consistency verification for DOCX imports.
func VerifyDocxQuestionsShiftLeft(ctx context.Context, py *pytools.Client, rows []PreparedDocxQuestion) {
	totalCtx, cancel := context.WithTimeout(ctx, shiftLeftWitnessTotal)
	defer cancel()
	calls := 0
	for i := range rows {
		r := &rows[i]
		ReconcileDocxScoreConservation(r)
		checkAIChoiceSelfConsistency(r.Kind, r.AnswerSource, r.AnswerLatex, r.StructuredOptions, r.Parts, &r.AnswerConflict, &r.MergeDiagnostics)
		if py != nil && calls < shiftLeftWitnessMaxCalls && !r.AnswerConflict &&
			shouldCheckShortMathConsistency(r.Kind, r.AnswerSource, r.AnswerLatex, r.AnalysisLatex, len(r.Parts) > 0) {
			calls++
			runSingleMathWitnessCheck(totalCtx, py, r.AnswerLatex, r.AnalysisLatex, &r.AnswerConflict, &r.MathWitnessStatus, &r.MergeDiagnostics)
		}
	}
}

// VerifyRecognizedQuestionShiftLeft applies shift-left verification for single-question photo recognition.
func VerifyRecognizedQuestionShiftLeft(ctx context.Context, py *pytools.Client, rec *recognizedSingleQ) {
	if rec == nil {
		return
	}
	reconcilePartsAndParentScore(&rec.MaxScore, rec.Parts, &rec.MergeDiagnostics)
	checkAIChoiceSelfConsistency(rec.Kind, rec.AnswerSource, rec.AnswerLatex, rec.StructuredOptions, rec.Parts, &rec.AnswerConflict, &rec.MergeDiagnostics)
	if py != nil && !rec.AnswerConflict &&
		shouldCheckShortMathConsistency(rec.Kind, rec.AnswerSource, rec.AnswerLatex, rec.AnalysisLatex, len(rec.Parts) > 0) {
		runSingleMathWitnessCheck(ctx, py, rec.AnswerLatex, rec.AnalysisLatex, &rec.AnswerConflict, &rec.MathWitnessStatus, &rec.MergeDiagnostics)
	}
}
