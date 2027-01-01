package pool

import (
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

var (
	reBarePlaceholderStem     = regexp.MustCompile(`^第\s*[^\s]{1,32}\s*题$`)
	unresolvedAnalysisMarkers = []string{
		"冲突待核",
		"未经数值沙箱验证",
	}
	placeholderStemMarkers = []string{
		"自由直批占位",
		"纯答题卡占位",
		"可在试卷校对台补全原题干",
		"待补充原题干",
	}
)

func isPlaceholderStem(stem string) bool {
	s := strings.TrimSpace(stem)
	if s == "" || s == "（Word 试卷内容）" || s == "(Word 试卷内容)" {
		return true
	}
	if reBarePlaceholderStem.MatchString(s) {
		return true
	}
	for _, marker := range placeholderStemMarkers {
		if strings.Contains(s, marker) {
			return true
		}
	}
	return false
}

func isPlaceholderPartStem(stem, partNo string) bool {
	s := strings.TrimSpace(stem)
	if s == "" {
		return true
	}
	if n := strings.TrimSpace(partNo); n != "" && s == n {
		return true
	}
	return isPlaceholderStem(s)
}

func findUnresolvedAnalysisWarning(analysis string, parts []QuestionPart) string {
	for _, marker := range unresolvedAnalysisMarkers {
		if strings.Contains(analysis, marker) {
			return marker
		}
		for _, p := range parts {
			if strings.Contains(p.AnalysisLatex, marker) {
				return marker
			}
		}
	}
	return ""
}

func needsTeacherAnswerSource(src string) bool {
	switch strings.TrimSpace(src) {
	case "", "ai_generated", "ai_unverified", "none":
		return true
	default:
		return false
	}
}

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	return poolStatus != "verified" && (answerSource == "ai_generated" || answerSource == "ai_unverified")
}

func hasNonNullJSONBytes(raw []byte) bool {
	t := strings.TrimSpace(string(raw))
	return t != "" && t != "null"
}

func toExportPoolOptions(opts []StructuredOption, vectorOnly, simulateTrigger bool) []exports.StructuredOption {
	out := make([]exports.StructuredOption, len(opts))
	for i, o := range opts {
		key := o.FigureImageKey
		if simulateTrigger && vectorOnly && o.FigureSvg != nil && exports.SanitizeSVG(*o.FigureSvg) != "" {
			key = nil
		}
		out[i] = exports.StructuredOption{
			Key:            o.Key,
			ContentLatex:   o.ContentLatex,
			FigureSVG:      o.FigureSvg,
			FigureImageKey: key,
		}
	}
	return out
}

func checkQuestionVerifyReadiness(
	stem, analysis, figKind, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
	simulateTrigger bool,
) string {
	if isPlaceholderStem(stem) {
		return "占位题缺少完整题干，请先补充原题内容后再确认入库"
	}
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干，请先补充原题内容后再确认入库"
		}
	}
	if marker := findUnresolvedAnalysisWarning(analysis, parts); marker != "" {
		return "题目解析仍包含未消解的 AI 告警标记（" + marker + "），请人工核对并清除后再确认入库"
	}

	stemVec := exports.IsMathVectorKind(figKind)
	effStemKey := strings.TrimSpace(derefStr(figKey))
	if simulateTrigger && stemVec && figSvg != nil && exports.SanitizeSVG(*figSvg) != "" {
		effStemKey = ""
	}
	expOpts := toExportPoolOptions(opts, stemVec, simulateTrigger)
	expParts := make([]exports.QuestionPart, len(parts))
	for i, p := range parts {
		partVec := stemVec || exports.IsMathVectorKind(p.FigureKind)
		pKey := p.FigureImageKey
		if simulateTrigger && partVec && p.FigureSvg != nil && exports.SanitizeSVG(*p.FigureSvg) != "" {
			pKey = nil
		}
		expParts[i] = exports.QuestionPart{
			ID:                p.ID,
			PartNo:            p.PartNo,
			Kind:              p.Kind,
			MaxScore:          p.MaxScore,
			StemLatex:         p.StemLatex,
			OptionLayout:      p.OptionLayout,
			FigureKind:        p.FigureKind,
			FigureSVG:         p.FigureSvg,
			FigureImageKey:    pKey,
			StructuredOptions: toExportPoolOptions(p.StructuredOptions, partVec, simulateTrigger),
		}
	}
	media := exports.ExportQuestion{
		FigureKind:        figKind,
		StemLatex:         stem,
		OptionLayout:      optLayout,
		FigureImageKey:    effStemKey,
		FigureSVG:         derefStr(figSvg),
		FigureTikZ:        derefStr(figTikz),
		HasDiagramSpec:    hasDiag,
		StructuredOptions: expOpts,
		Parts:             expParts,
	}
	if prob := media.AssemblyVectorProblem(); prob != "" {
		return "配图未就绪（" + prob + "），请先完成矢量重绘或配图审校后再确认入库"
	}
	checkKey := func(k string) string {
		if strings.TrimSpace(k) != "" && history.UnreviewedBitmap(k) {
			return "存在未审校的原卷裁片或历史位图，请先完成配图审校后再确认入库"
		}
		return ""
	}
	if prob := checkKey(effStemKey); prob != "" {
		return prob
	}
	for _, o := range expOpts {
		if prob := checkKey(derefStr(o.FigureImageKey)); prob != "" {
			return prob
		}
	}
	for _, p := range expParts {
		if prob := checkKey(derefStr(p.FigureImageKey)); prob != "" {
			return prob
		}
		for _, o := range p.StructuredOptions {
			if prob := checkKey(derefStr(o.FigureImageKey)); prob != "" {
				return prob
			}
		}
	}
	return ""
}
