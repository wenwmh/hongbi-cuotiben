package papers

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func isPlaceholderStem(stem, no string) bool {
	return domainpolicy.IsPlaceholderStem(stem, no)
}

func isPlaceholderPartStem(stem, partNo string) bool {
	return domainpolicy.IsPlaceholderStem(stem, partNo)
}

func findUnresolvedAnalysisWarning(analysis string, parts []QuestionPart) string {
	var partsJSON []byte
	if len(parts) > 0 {
		partsJSON = mustJSON(parts)
	}
	return domainpolicy.FindUnresolvedAnalysisWarning(analysis, partsJSON)
}

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	return domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:   poolStatus,
		AnswerSource: answerSource,
	})
}

func paperConfirmBlockerForFields(stem, no, analysis string, parts []QuestionPart, hasConflict bool, mathWitness string) string {
	if isPlaceholderStem(stem, no) {
		return "占位题缺少完整题干，请先补充原题内容后再确认参考答案"
	}
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干，请先补充原题内容后再确认参考答案"
		}
	}
	if hasConflict {
		return "题目存在未消解的答案冲突待核，请先核对修改答案与解析后再确认参考答案"
	}
	switch strings.ToLower(strings.TrimSpace(mathWitness)) {
	case "falsified":
		return "数值沙箱证伪了当前答案或定锚结论，请重新核定答案与解析后再确认参考答案"
	case "unverified":
		return "题目存在未经数值沙箱验证的结论，请先核对修改答案与解析后再确认参考答案"
	}
	if marker := findUnresolvedAnalysisWarning(analysis, parts); marker != "" {
		return "题目解析仍包含未消解的 AI 告警标记（" + marker + "），请先核对并清除标记后再确认参考答案"
	}
	return ""
}

func paperConfirmAnswerBlocker(a editWriteArgs) string {
	return paperConfirmBlockerForFields(a.normStem, a.nextNo, a.nextAna, a.nextPoolParts, a.trust.hasAnswerConflict, a.trust.mathWitnessStatus)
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
	SourceKind        string
	No                string
	StemLatex         string
	OptionLayout      string
	AnalysisLatex     string
	AnswerSource      string
	FigureKind        string
	FigureImageKey    *string
	FigureSvg         *string
	FigureTikz        *string
	ReviewedSvgHash   *string
	HasDiagramSpec    bool
	HasAnswerConflict bool
	MathWitnessStatus string
	StructuredOpts    []StructuredOption
	Parts             []QuestionPart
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
	if in.HasAnswerConflict {
		return "candidate"
	}
	switch strings.ToLower(strings.TrimSpace(in.MathWitnessStatus)) {
	case "unverified", "falsified":
		return "candidate"
	}
	if findUnresolvedAnalysisWarning(in.AnalysisLatex, in.Parts) != "" {
		return "candidate"
	}
	if domainpolicy.PendingVectorReview(in.FigureKind, derefStr(in.FigureSvg), in.ReviewedSvgHash) {
		return "candidate"
	}
	return "verified"
}

func resolveEditedPoolStatus(a editWriteArgs) string {
	return resolvePaperPoolStatus(paperPoolStatusInput{
		SourceKind:        a.livePaper.SourceKind,
		No:                a.nextNo,
		StemLatex:         a.normStem,
		OptionLayout:      a.normLayout,
		AnalysisLatex:     a.nextAna,
		AnswerSource:      a.nextAnsSrc,
		FigureKind:        a.nextFigKind,
		FigureImageKey:    a.baseFigKey,
		FigureSvg:         a.cleanSvg,
		FigureTikz:        a.nextTikz,
		ReviewedSvgHash:   a.trust.reviewedSvgHash,
		HasDiagramSpec:    hasNonNullJSON(a.nextDiagram),
		HasAnswerConflict: a.trust.hasAnswerConflict,
		MathWitnessStatus: a.trust.mathWitnessStatus,
		StructuredOpts:    a.normStruct,
		Parts:             a.nextPoolParts,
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
	if q.IsPlaceholderStem || isPlaceholderStem(q.StemLatex, no) {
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
	if domainpolicy.PendingVectorReview(q.FigureKind, derefStr(q.FigureSvg), q.ReviewedSvgHash) {
		return "矢量配图尚未人工审校确认"
	}
	if q.HasAnswerConflict {
		return "题目存在未消解的答案冲突待核"
	}
	switch strings.ToLower(strings.TrimSpace(q.MathWitnessStatus)) {
	case "falsified":
		return "数值沙箱证伪了当前答案或定锚结论"
	case "unverified":
		return "题目存在未经数值沙箱验证的结论"
	}
	if isUnverifiedAIQuestion(q.PoolStatus, q.AnswerSource) {
		return "尚未确认参考答案"
	}
	if marker := findUnresolvedAnalysisWarning(q.AnalysisLatex, parts); marker != "" {
		return "解析仍含未消解告警（" + marker + "）"
	}
	return ""
}
