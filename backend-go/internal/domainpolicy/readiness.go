package domainpolicy

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

// Canonical blocker codes emitted by ComputeQuestionReadiness.
const (
	BlockerPlaceholderStem       = "placeholder_stem"
	BlockerAnswerConflict        = "answer_conflict"
	BlockerMathWitnessUnverified = "math_witness_unverified"
	BlockerMathWitnessFalsified  = "math_witness_falsified"
	BlockerFigureUnready         = "figure_unready"
	BlockerIncompleteStatus      = "incomplete_status"
	BlockerUnconfirmedAIAnswer   = "unconfirmed_ai_answer"
	BlockerUnverifiedPoolStatus  = "unverified_pool_status"
)

// ReadinessBlocker explains a single domain invariant preventing an action.
type ReadinessBlocker struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// QuestionReadiness exposes server-driven action capabilities and blockers to clients.
type QuestionReadiness struct {
	CanVerify        bool               `json:"canVerify"`
	CanConfirmAnswer bool               `json:"canConfirmAnswer"`
	CanAssemble      bool               `json:"canAssemble"`
	Blockers         []ReadinessBlocker `json:"blockers"`
}

// QuestionReadinessInput collects all fields needed to compute QuestionReadiness.
type QuestionReadinessInput struct {
	PoolStatus            string
	AnswerSource          string
	StemLatex             string
	DisplayNo             string
	AnalysisLatex         string
	PartsJSON             []byte
	StructuredOptionsJSON []byte
	FigureKind            string
	FigureSvg             string
	FigureImageKey        string
	ReviewedSvgHash       *string
	FigureProblem         string
	HasAnswerConflict     bool
	MathWitnessStatus     string
	IsPlaceholderStem     bool
}

type optionMediaField struct {
	FigureSvg      *string `json:"figureSvg"`
	FigureImageKey *string `json:"figureImageKey"`
}

type partMediaField struct {
	FigureKind        string             `json:"figureKind"`
	FigureSvg         *string            `json:"figureSvg"`
	FigureImageKey    *string            `json:"figureImageKey"`
	StructuredOptions []optionMediaField `json:"structuredOptions"`
}

// ComputeQuestionReadiness evaluates CanConfirmAnswer, CanVerify, CanAssemble,
// and the ordered list of human-readable ReadinessBlockers.
func ComputeQuestionReadiness(in QuestionReadinessInput) QuestionReadiness {
	blockers, blocksConfirm := collectConfirmBlockers(in)
	blocksVerify := blocksConfirm
	blocksAssemble := blocksConfirm
	explained := len(blockers) > 0

	if figProb := diagnoseFigureReadiness(in); figProb != "" {
		blocksVerify, blocksAssemble, explained = true, true, true
		blockers = append(blockers, ReadinessBlocker{Code: BlockerFigureUnready, Message: figProb})
	}

	st := strings.ToLower(strings.TrimSpace(in.PoolStatus))
	src := strings.ToLower(strings.TrimSpace(in.AnswerSource))
	if st == "incomplete" {
		blocksVerify, blocksAssemble = true, true
		if !explained {
			blockers = append(blockers, ReadinessBlocker{
				Code:    BlockerIncompleteStatus,
				Message: "题目状态尚未完备，请补全题干与配图后再审定入库",
			})
		}
	}
	if src == "ai_generated" || src == "ai_unverified" {
		blocksAssemble = true
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerUnconfirmedAIAnswer,
			Message: "参考答案仍为未确认的 AI 生成来源，请先确认参考答案并审定入库",
		})
	}
	if st != "verified" {
		blocksAssemble = true
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerUnverifiedPoolStatus,
			Message: "题目尚未完成审定入库，不可直接用于正式组卷",
		})
	}

	return QuestionReadiness{
		CanVerify:        !blocksVerify,
		CanConfirmAnswer: !blocksConfirm,
		CanAssemble:      !blocksAssemble,
		Blockers:         blockers,
	}
}

func collectConfirmBlockers(in QuestionReadinessInput) ([]ReadinessBlocker, bool) {
	blockers := make([]ReadinessBlocker, 0)
	if in.IsPlaceholderStem || HasPlaceholderStem(in.StemLatex, in.DisplayNo, in.PartsJSON) {
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerPlaceholderStem,
			Message: "题目或子问题干仍为占位内容，请先补全完整原题干",
		})
	}
	partsWarn, rawFallback := parseWarningParts(in.PartsJSON)
	if in.HasAnswerConflict || hasWarningMarker(in.AnalysisLatex, partsWarn, rawFallback, "冲突待核") {
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerAnswerConflict,
			Message: "题目解析包含未消解的答案冲突待核标记，请人工核对并清除标记",
		})
	}
	mw := strings.ToLower(strings.TrimSpace(in.MathWitnessStatus))
	hasWitnessTag := hasWarningMarker(in.AnalysisLatex, partsWarn, rawFallback, "未经数值沙箱验证") ||
		hasWarningMarker(in.AnalysisLatex, partsWarn, rawFallback, "未经沙箱验证")
	if mw == "falsified" {
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerMathWitnessFalsified,
			Message: "数值沙箱证伪了当前答案或定锚结论，请重新核定答案与解析",
		})
	} else if mw == "unverified" || hasWitnessTag {
		blockers = append(blockers, ReadinessBlocker{
			Code:    BlockerMathWitnessUnverified,
			Message: "题目解析仍含未经数值沙箱验证的结论，请人工核对并清除标记",
		})
	}
	return blockers, len(blockers) > 0
}

func diagnoseFigureReadiness(in QuestionReadinessInput) string {
	if prob := strings.TrimSpace(in.FigureProblem); prob != "" {
		return prob
	}
	opts := parseOptionMedia(in.StructuredOptionsJSON)
	parts := parsePartMedia(in.PartsJSON)
	stemVec := figurepolicy.VectorOnly(in.FigureKind)
	hasStemSVG := strings.TrimSpace(in.FigureSvg) != ""

	if prob := checkVectorMedia(in.StemLatex, stemVec, hasStemSVG, in.FigureImageKey, opts, parts); prob != "" {
		return prob
	}
	return checkUnreviewedBitmaps(in.FigureKind, stemVec, hasStemSVG, in.FigureImageKey, opts, parts)
}

func checkVectorMedia(stem string, stemVec, hasStemSVG bool, stemKey string, opts []optionMediaField, parts []partMediaField) string {
	hasOtherSVG, optProb := inspectOptionVectorMedia(opts, stemVec, "数理配图选项仍为位图裁片，请先完成矢量重绘")
	if optProb != "" {
		return optProb
	}
	for _, p := range parts {
		partSVG, prob := inspectPartVectorMedia(p, stemVec)
		if prob != "" {
			return prob
		}
		if partSVG {
			hasOtherSVG = true
		}
	}
	if stemVec && !hasStemSVG && (strings.TrimSpace(stemKey) != "" || figurepolicy.RequiresStemVector(stem, hasOtherSVG)) {
		return "数理配图缺少合规矢量图，请先完成矢量重绘"
	}
	return ""
}

func inspectOptionVectorMedia(opts []optionMediaField, vecOnly bool, rasterMsg string) (bool, string) {
	sawSVG := false
	for _, o := range opts {
		if hasNonEmptyPtr(o.FigureSvg) {
			sawSVG = true
		} else if vecOnly && hasNonEmptyPtr(o.FigureImageKey) {
			return false, rasterMsg
		}
	}
	return sawSVG, ""
}

func inspectPartVectorMedia(p partMediaField, stemVec bool) (bool, string) {
	partVec := stemVec || figurepolicy.VectorOnly(p.FigureKind)
	pOptSVG, prob := inspectOptionVectorMedia(p.StructuredOptions, partVec, "数理配图子问选项仍为位图裁片，请先完成矢量重绘")
	if prob != "" {
		return false, prob
	}
	pSVG := hasNonEmptyPtr(p.FigureSvg)
	if !pSVG && partVec && (hasNonEmptyPtr(p.FigureImageKey) || figurepolicy.RequiresPartVector(p.FigureKind, pOptSVG)) {
		return false, "数理配图子问缺少合规矢量图，请先完成矢量重绘"
	}
	return pSVG || pOptSVG, ""
}

func checkUnreviewedBitmaps(stemKind string, stemVec, hasStemSVG bool, stemKey string, opts []optionMediaField, parts []partMediaField) string {
	const msg = "存在未审校的原卷裁片或历史位图，请先完成配图审校"
	if hasBlockedBitmap(stemKind, stemVec && hasStemSVG, stemKey) || hasBlockedOptionBitmap(stemKind, stemVec, opts) {
		return msg
	}
	for _, p := range parts {
		pKind := p.FigureKind
		if stemVec {
			pKind = stemKind
		}
		pVec := figurepolicy.VectorOnly(pKind)
		if hasBlockedBitmap(pKind, pVec && hasNonEmptyPtr(p.FigureSvg), derefPtr(p.FigureImageKey)) ||
			hasBlockedOptionBitmap(pKind, pVec, p.StructuredOptions) {
			return msg
		}
	}
	return ""
}

func hasBlockedOptionBitmap(kind string, vecOnly bool, opts []optionMediaField) bool {
	for _, o := range opts {
		if hasBlockedBitmap(kind, vecOnly && hasNonEmptyPtr(o.FigureSvg), derefPtr(o.FigureImageKey)) {
			return true
		}
	}
	return false
}

func hasBlockedBitmap(kind string, coveredByVector bool, rawKey string) bool {
	if coveredByVector {
		return false
	}
	k := strings.TrimSpace(rawKey)
	if k == "" {
		return false
	}
	return strings.Contains(k, "/figures/docx-") || figurepolicy.ReusableImageKey(kind, &k) == nil
}

func parseOptionMedia(raw []byte) []optionMediaField {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("[]")) {
		return nil
	}
	var out []optionMediaField
	_ = json.Unmarshal(trimmed, &out)
	return out
}

func parsePartMedia(raw []byte) []partMediaField {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("[]")) {
		return nil
	}
	var out []partMediaField
	_ = json.Unmarshal(trimmed, &out)
	return out
}

func hasNonEmptyPtr(p *string) bool {
	return p != nil && strings.TrimSpace(*p) != ""
}

func derefPtr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
