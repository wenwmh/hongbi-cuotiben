package papers

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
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

func paperConfirmBlockerForFields(stem, no, analysis string, parts []QuestionPart) string {
	if isPlaceholderStem(stem, no) {
		return "占位题缺少完整题干，请先补充原题内容后再确认参考答案"
	}
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干，请先补充原题内容后再确认参考答案"
		}
	}
	if marker := findUnresolvedAnalysisWarning(analysis, parts); marker != "" {
		return "题目解析仍包含未消解的 AI 告警标记（" + marker + "），请先核对并清除标记后再确认参考答案"
	}
	return ""
}

func paperConfirmAnswerBlocker(a editWriteArgs) string {
	return paperConfirmBlockerForFields(a.normStem, a.nextNo, a.nextAna, a.nextPoolParts)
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

type paperPoolStatusInput struct {
	SourceKind     string
	No             string
	StemLatex      string
	OptionLayout   string
	AnalysisLatex  string
	AnswerSource   string
	FigureKind     string
	FigureImageKey *string
	FigureSvg      *string
	FigureTikz     *string
	HasDiagramSpec bool
	StructuredOpts []StructuredOption
	Parts          []QuestionPart
}

func resolvePaperPoolStatus(in paperPoolStatusInput) string {
	if isPlaceholderStem(in.StemLatex, in.No) {
		return "incomplete"
	}
	for _, p := range in.Parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "incomplete"
		}
	}
	if paperQuestionFigureProblem(
		in.FigureKind, in.StemLatex, in.OptionLayout,
		in.FigureImageKey, in.FigureSvg, in.FigureTikz,
		in.HasDiagramSpec, in.StructuredOpts, in.Parts,
	) != "" {
		return "incomplete"
	}
	if in.SourceKind == "draft" {
		return "candidate"
	}
	if in.AnswerSource != "official" && in.AnswerSource != "teacher" {
		return "candidate"
	}
	if findUnresolvedAnalysisWarning(in.AnalysisLatex, in.Parts) != "" {
		return "candidate"
	}
	return "verified"
}

func resolveEditedPoolStatus(a editWriteArgs) string {
	return resolvePaperPoolStatus(paperPoolStatusInput{
		SourceKind:     a.livePaper.SourceKind,
		No:             a.nextNo,
		StemLatex:      a.normStem,
		OptionLayout:   a.normLayout,
		AnalysisLatex:  a.nextAna,
		AnswerSource:   a.nextAnsSrc,
		FigureKind:     a.nextFigKind,
		FigureImageKey: a.baseFigKey,
		FigureSvg:      a.cleanSvg,
		FigureTikz:     a.nextTikz,
		HasDiagramSpec: hasNonNullJSON(a.nextDiagram),
		StructuredOpts: a.normStruct,
		Parts:          a.nextPoolParts,
	})
}

func promoteQuestionFigureProblem(q sqlcgen.LockPaperReferencedQuestionsRow) string {
	media := exports.ExportQuestion{
		FigureKind:     q.FigureKind,
		StemLatex:      q.StemLatex,
		OptionLayout:   q.OptionLayout,
		FigureImageKey: derefStr(q.FigureImageKey),
		FigureSVG:      derefStr(q.FigureSvg),
		FigureTikZ:     derefStr(q.FigureTikz),
		HasDiagramSpec: hasNonNullJSON(q.DiagramSpec),
	}
	if json.Unmarshal(q.StructuredOptions, &media.StructuredOptions) != nil ||
		json.Unmarshal(q.Parts, &media.Parts) != nil {
		return "题目配图数据异常"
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
	if prob := checkKey(media.FigureImageKey); prob != "" {
		return prob
	}
	for _, o := range media.StructuredOptions {
		if prob := checkKey(derefStr(o.FigureImageKey)); prob != "" {
			return prob
		}
	}
	for _, p := range media.Parts {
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

func promoteQuestionBlocker(no string, q sqlcgen.LockPaperReferencedQuestionsRow) string {
	if q.PoolStatus == "incomplete" {
		return "题目内容或配图不完整"
	}
	if isPlaceholderStem(q.StemLatex, no) {
		return "缺少完整题干"
	}
	parts := parseQuestionParts(q.Parts)
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干"
		}
	}
	if prob := promoteQuestionFigureProblem(q); prob != "" {
		return prob
	}
	if isUnverifiedAIQuestion(q.PoolStatus, q.AnswerSource) {
		return "尚未确认参考答案"
	}
	if marker := findUnresolvedAnalysisWarning(q.AnalysisLatex, parts); marker != "" {
		return "解析仍含未消解告警（" + marker + "）"
	}
	return ""
}
