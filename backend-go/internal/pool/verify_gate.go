package pool

import (
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func isPlaceholderStem(stem string) bool {
	return domainpolicy.IsPlaceholderStem(stem, "")
}

func isPlaceholderPartStem(stem, partNo string) bool {
	return domainpolicy.IsPlaceholderStem(stem, partNo)
}

func findUnresolvedAnalysisWarning(analysis string, parts []QuestionPart) string {
	var partsJSON []byte
	if len(parts) > 0 {
		partsJSON = marshalJSONArray(parts)
	}
	return domainpolicy.FindUnresolvedAnalysisWarning(analysis, partsJSON)
}

func needsTeacherAnswerSource(src string) bool {
	switch strings.TrimSpace(src) {
	case "", "ai_generated", "ai_unverified", "none":
		return true
	default:
		return false
	}
}

func hasPlaceholderStemOrPart(stem string, parts []QuestionPart) bool {
	if isPlaceholderStem(stem) {
		return true
	}
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return true
		}
	}
	return false
}

func checkAnswerConfirmBlocker(stem, analysis string, parts []QuestionPart, hasConflict bool, mathWitness string) string {
	if isPlaceholderStem(stem) {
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

func checkQuestionFigureReadiness(
	figKind, stem, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
	simulateTrigger bool,
) string {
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

func checkQuestionVerifyReadiness(
	stem, analysis, figKind, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
	simulateTrigger bool,
	hasConflict bool,
	mathWitness string,
	pendingVector bool,
) string {
	if isPlaceholderStem(stem) {
		return "占位题缺少完整题干，请先补充原题内容后再确认入库"
	}
	for _, p := range parts {
		if isPlaceholderPartStem(p.StemLatex, p.PartNo) {
			return "复合题小问缺少完整题干，请先补充原题内容后再确认入库"
		}
	}
	if hasConflict {
		return "题目存在未消解的答案冲突待核，请先核对修改答案与解析后再确认入库"
	}
	switch strings.ToLower(strings.TrimSpace(mathWitness)) {
	case "falsified":
		return "数值沙箱证伪了当前答案或定锚结论，请重新核定答案与解析后再确认入库"
	case "unverified":
		return "题目存在未经数值沙箱验证的结论，请人工核对后再确认入库"
	}
	if marker := findUnresolvedAnalysisWarning(analysis, parts); marker != "" {
		return "题目解析仍包含未消解的 AI 告警标记（" + marker + "），请人工核对并清除后再确认入库"
	}
	if prob := checkQuestionFigureReadiness(
		figKind, stem, optLayout, figKey, figSvg, figTikz, hasDiag, opts, parts, simulateTrigger,
	); prob != "" {
		return prob
	}
	if pendingVector {
		return "矢量配图尚未人工审校确认，请先审校矢量图后再确认入库"
	}
	return ""
}

func resolveCreatedPoolStatus(
	hasExplicitStatus bool,
	requestedStatus, answerSource, stem, analysis, figKind, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
) (string, error) {
	if answerSource == "teacher" || answerSource == "official" {
		if msg := checkAnswerConfirmBlocker(stem, analysis, parts, false, "not_applicable"); msg != "" {
			return "", errConflict(msg)
		}
	}
	aiUnverified := answerSource == "ai_generated" || answerSource == "ai_unverified"
	verifyErr := checkQuestionVerifyReadiness(
		stem, analysis, figKind, optLayout, figKey, figSvg, figTikz, hasDiag, opts, parts, true, false, "not_applicable", false,
	)
	if hasExplicitStatus && requestedStatus == "verified" {
		if aiUnverified {
			return "", errConflict("未确认的 AI 答案来源不可直接标记为已审入库，请先确认参考答案")
		}
		if verifyErr != "" {
			return "", errConflict(verifyErr)
		}
		return "verified", nil
	}
	if !hasExplicitStatus {
		if hasPlaceholderStemOrPart(stem, parts) ||
			checkQuestionFigureReadiness(figKind, stem, optLayout, figKey, figSvg, figTikz, hasDiag, opts, parts, true) != "" {
			return "incomplete", nil
		}
		if aiUnverified || findUnresolvedAnalysisWarning(analysis, parts) != "" {
			return "candidate", nil
		}
		return "verified", nil
	}
	return requestedStatus, nil
}

func resolveArchivePoolStatus(
	requestedStatus, answerSource, stem, analysis, figKind, optLayout string,
	figKey, figSvg, figTikz *string,
	hasDiag bool,
	opts []StructuredOption,
	parts []QuestionPart,
) string {
	status := requestedStatus
	if status == "" {
		status = "verified"
	}
	if status == "incomplete" {
		return "incomplete"
	}
	if hasPlaceholderStemOrPart(stem, parts) ||
		checkQuestionFigureReadiness(figKind, stem, optLayout, figKey, figSvg, figTikz, hasDiag, opts, parts, true) != "" {
		return "incomplete"
	}
	if answerSource == "ai_generated" || answerSource == "ai_unverified" ||
		findUnresolvedAnalysisWarning(analysis, parts) != "" {
		if status == "verified" {
			return "candidate"
		}
	}
	return status
}

func resolvePatchedPoolState(
	livePoolStatus string,
	patch *parsedUpdateQuestion,
	norm normalizedQuestionContent,
	nextPoolStatus, nextAnsSrc, nextAna, nextFigKind string,
	nextFigKey, nextFigTikz *string,
	nextDiagSpec []byte,
	trust patchTrustState,
) (string, string, error) {
	enforcePendingVec := trust.pendingVector &&
		((livePoolStatus != "verified" && !patch.HasFigureSvg) ||
			(patch.VectorReviewed != nil && !*patch.VectorReviewed))
	verifyErr := checkQuestionVerifyReadiness(
		norm.StemLatex, nextAna, nextFigKind, norm.OptionLayout,
		nextFigKey, norm.FigureSvg, nextFigTikz,
		hasNonNullJSONBytes(nextDiagSpec), norm.StructuredOptions, norm.Parts, true,
		trust.hasAnswerConflict, trust.mathWitnessStatus, enforcePendingVec,
	)
	if nextAnsSrc == "teacher" || nextAnsSrc == "official" {
		if msg := checkAnswerConfirmBlocker(norm.StemLatex, nextAna, norm.Parts, trust.hasAnswerConflict, trust.mathWitnessStatus); msg != "" {
			return "", "", errConflict(msg)
		}
	}
	if !patch.HasPoolStatus &&
		(livePoolStatus == "candidate" || livePoolStatus == "incomplete") &&
		(nextAnsSrc == "teacher" || nextAnsSrc == "official") &&
		verifyErr == "" {
		nextPoolStatus = "verified"
	}
	if nextPoolStatus == "verified" {
		if verifyErr != "" {
			return "", "", errConflict(verifyErr)
		}
		if patch.HasAnswerSource && (patch.AnswerSource == "ai_generated" || patch.AnswerSource == "ai_unverified") {
			return "", "", errConflict("未确认的 AI 答案来源不可直接标记为已审入库，请先确认参考答案")
		}
		if patch.HasPoolStatus && patch.PoolStatus == "verified" && needsTeacherAnswerSource(nextAnsSrc) {
			nextAnsSrc = "teacher"
		} else if nextAnsSrc == "ai_generated" || nextAnsSrc == "ai_unverified" {
			return "", "", errConflict("未确认的 AI 答案来源不可直接标记为已审入库，请先确认参考答案")
		}
	}
	return nextPoolStatus, nextAnsSrc, nil
}
