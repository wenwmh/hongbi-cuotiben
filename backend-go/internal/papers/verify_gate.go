package papers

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

func isPlaceholderStem(stem, no string) bool {
	s := strings.TrimSpace(stem)
	if s == "" || s == "（Word 试卷内容）" || s == "(Word 试卷内容)" {
		return true
	}
	if n := strings.TrimSpace(no); n != "" && s == "第 "+n+" 题" {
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
	return isPlaceholderStem(s, partNo)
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

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	return poolStatus != "verified" && answerSource != "official" && answerSource != "teacher"
}

func paperConfirmAnswerBlocker(a editWriteArgs) string {
	if isPlaceholderStem(a.normStem, a.nextNo) {
		return "占位题缺少完整题干，请先补充原题内容后再确认参考答案"
	}
	for _, p := range a.nextPoolParts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干，请先补充原题内容后再确认参考答案"
		}
	}
	if marker := findUnresolvedAnalysisWarning(a.nextAna, a.nextPoolParts); marker != "" {
		return "题目解析仍包含未消解的 AI 告警标记（" + marker + "），请先核对并清除标记后再确认参考答案"
	}
	return ""
}

func toExportStructuredOptions(opts []StructuredOption, vectorOnly bool) []exports.StructuredOption {
	out := make([]exports.StructuredOption, len(opts))
	for i, o := range opts {
		key := o.FigureImageKey
		if vectorOnly && o.FigureSvg != nil && exports.SanitizeSVG(*o.FigureSvg) != "" {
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

func paperQuestionFigureProblem(
	figKind, stem, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
) string {
	stemVec := exports.IsMathVectorKind(figKind)
	effStemKey := strings.TrimSpace(derefStr(figKey))
	if stemVec && figSvg != nil && exports.SanitizeSVG(*figSvg) != "" {
		effStemKey = ""
	}
	expOpts := toExportStructuredOptions(opts, stemVec)
	expParts := make([]exports.QuestionPart, len(parts))
	for i, p := range parts {
		partVec := stemVec || exports.IsMathVectorKind(p.FigureKind)
		pKey := p.FigureImageKey
		if partVec && p.FigureSvg != nil && exports.SanitizeSVG(*p.FigureSvg) != "" {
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
			StructuredOptions: toExportStructuredOptions(p.StructuredOptions, partVec),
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
		return prob
	}
	checkKey := func(k string) string {
		if strings.TrimSpace(k) != "" && history.UnreviewedBitmap(k) {
			return "存在未审校裁片"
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

func canPromotePaperQuestionToVerified(a editWriteArgs) bool {
	if a.livePaper.SourceKind == "draft" {
		return false
	}
	if a.nextAnsSrc != "teacher" && a.nextAnsSrc != "official" {
		return false
	}
	if isPlaceholderStem(a.normStem, a.nextNo) {
		return false
	}
	for _, p := range a.nextPoolParts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return false
		}
	}
	if findUnresolvedAnalysisWarning(a.nextAna, a.nextPoolParts) != "" {
		return false
	}
	return paperQuestionFigureProblem(
		a.nextFigKind, a.normStem, a.normLayout,
		a.baseFigKey, a.cleanSvg, a.nextTikz,
		hasNonNullJSON(a.nextDiagram), a.normStruct, a.nextPoolParts,
	) == ""
}

func resolveEditedPoolStatus(a editWriteArgs, current string) string {
	if current == "verified" {
		return "verified"
	}
	if (current == "candidate" || current == "incomplete") && canPromotePaperQuestionToVerified(a) {
		return "verified"
	}
	return current
}
