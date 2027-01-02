package papers

import (
	"fmt"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type mergedContent struct {
	resolvedMaxScore  float64
	normStem          string
	normJSON          []string
	normStruct        []StructuredOption
	normLayout        string
	mergedParts       []QuestionPart
	mergedAns         string
	mergedAna         string
	ansSrc            string
	figKind           string
	diagramSpec       []byte
	cleanSvg          *string
	figTikz           *string
	figCap            *string
	figImg            *string
	figMode           string
	mergedKP          []string
	combinedRubric    []RubricItem
	fp                string
	normText          string
	textUnchanged     bool
	embVec            string
	embSpace          string
	difficulty        *string
	assessmentSource  *string
	reviewedSvgHash   *string
	hasAnswerConflict bool
	mathWitnessStatus string
	mergeDiagnostics  []byte
}

func buildMergedContent(
	picked []sqlcgen.ListPaperQuestionsByPaperIDRow,
	req mergePaperQuestionsRequest,
	autoEmbed bool,
) (mergedContent, error) {
	first := picked[0]
	var combinedRubric []RubricItem
	var combinedOpts []string
	var parents []sqlcgen.ListPaperQuestionsByPaperIDRow
	var mergedParts []QuestionPart
	kpSeen := make(map[string]bool)
	var mergedKP []string
	var rawScoreSum float64
	for _, q := range picked {
		parts := parseQuestionParts(q.Parts)
		if len(parts) > 0 {
			parents = append(parents, q)
			combinedRubric = append(combinedRubric, parseRubricItems(q.Rubric)...)
			combinedOpts = append(combinedOpts, parseStringSlice(q.OptionsJson)...)
			mergedParts = append(mergedParts, applyPartScoresOverride(parts, parsePartScoreOverrideMap(q.PartScoresOverride))...)
		} else {
			mergedParts = append(mergedParts, asMergedPart(q, len(mergedParts)+1))
		}
		for _, k := range parseStringSlice(q.KnowledgePoints) {
			if !kpSeen[k] && len(mergedKP) < 100 {
				kpSeen[k] = true
				mergedKP = append(mergedKP, k)
			}
		}
		rawScoreSum += q.MaxScore
	}
	if len(combinedRubric) > 30 {
		return mergedContent{}, errBadRequest("合并后采分点总数超过上限 30 条，请先精简后再合并")
	}
	if len(combinedOpts) > 40 {
		return mergedContent{}, errBadRequest("合并后选项总数超过上限 40 项，请先精简后再合并")
	}
	deduplicateRubricIDs(combinedRubric)

	resolvedMaxScore := math.Round(rawScoreSum*100) / 100
	if req.MaxScore != nil {
		resolvedMaxScore = math.Round(*req.MaxScore*100) / 100
	}
	useSmart := req.DedupSharedStem == nil || *req.DedupSharedStem
	var mergedStem, mergedAns, mergedAna string
	if len(parents) == 0 {
		mergedStem = sharedPartStem(mergedParts, useSmart)
	} else if useSmart {
		stemItems := make([]struct{ No, StemLatex string }, len(parents))
		ansItems := make([]struct{ No, Text string }, len(parents))
		anaItems := make([]struct{ No, Text string }, len(parents))
		for i, q := range parents {
			stemItems[i] = struct{ No, StemLatex string }{q.No, q.StemLatex}
			ansItems[i] = struct{ No, Text string }{q.No, q.AnswerLatex}
			anaItems[i] = struct{ No, Text string }{q.No, q.AnalysisLatex}
		}
		mergedStem = MergeQuestionStemsSmart(stemItems)
		mergedAns = MergeSubquestionBlocksSmart(ansItems, "\n")
		mergedAna = MergeSubquestionBlocksSmart(anaItems, "\n\n")
	} else {
		var sParts, aParts, nParts []string
		for _, q := range parents {
			if t := strings.TrimSpace(q.StemLatex); t != "" {
				sParts = append(sParts, t)
			}
			if q.AnswerLatex != "" {
				aParts = append(aParts, q.AnswerLatex)
			}
			if q.AnalysisLatex != "" {
				nParts = append(nParts, q.AnalysisLatex)
			}
		}
		mergedStem = strings.Join(sParts, "\n\n")
		mergedAns = strings.Join(aParts, "\n")
		mergedAna = strings.Join(nParts, "\n\n")
	}
	if mergedStem == "" {
		mergedStem = first.StemLatex
	}

	if len(mergedParts) > 20 {
		return mergedContent{}, errBadRequest("合并后小问总数超过上限 20 项，请先精简后再合并")
	}
	rawPIDs := make([]string, len(mergedParts))
	for i, pt := range mergedParts {
		rawPIDs[i] = pt.ID
	}
	allocPIDs := allocateUniqueIDs(rawPIDs, "pt-")
	usedPartNos := make(map[string]bool)
	for i := range mergedParts {
		mergedParts[i].ID = allocPIDs[i]
		pNo := mergedParts[i].PartNo
		if usedPartNos[NormalizeQuestionNo(pNo)] {
			seq := i + 1
			for usedPartNos[NormalizeQuestionNo(fmt.Sprintf("(%d)", seq))] {
				seq++
			}
			pNo = fmt.Sprintf("(%d)", seq)
		}
		usedPartNos[NormalizeQuestionNo(pNo)] = true
		mergedParts[i].PartNo = pNo
	}
	if roundCents(sumPartsMaxScore(mergedParts)) != roundCents(resolvedMaxScore) {
		mergedParts = applyPartScoresOverride(mergedParts, scalePartScores(mergedParts, resolvedMaxScore))
	}
	sanitizePartsSVG(mergedParts)

	ansSrc, figKind, figMode := resolveMergedAnswerSource(picked), "none", "auto"
	var figImg, figSvg, figTikz, figCap, revHash *string
	var diagramSpec []byte
	for _, q := range parents {
		if figImg == nil && q.FigureImageKey != nil && *q.FigureImageKey != "" {
			figImg = q.FigureImageKey
			figMode = q.FigureMode
			if q.FigureKind != "none" {
				figKind = q.FigureKind
			}
			if len(q.DiagramSpec) > 0 && string(q.DiagramSpec) != "null" {
				diagramSpec = q.DiagramSpec
			}
		}
		if figSvg == nil && q.FigureSvg != nil {
			figSvg = q.FigureSvg
			revHash = q.ReviewedSvgHash
		}
		if figTikz == nil && q.FigureTikz != nil {
			figTikz = q.FigureTikz
		}
		if figCap == nil && q.FigureCaption != nil {
			figCap = q.FigureCaption
		}
	}
	if figKind == "none" {
		for _, q := range parents {
			if q.FigureKind != "none" {
				figKind = q.FigureKind
				break
			}
		}
	}
	var mergedStruct []StructuredOption
	var mergedOptsIn []string
	optLayout := "auto"
	if first.Kind == "choice" && len(parents) > 0 {
		mergedOptsIn = combinedOpts
		optLayout = parents[0].OptionLayout
		for _, q := range parents {
			mergedStruct = append(mergedStruct, parseStructuredOptions(q.StructuredOptions)...)
		}
		if len(mergedStruct) > 20 {
			mergedStruct = mergedStruct[:20]
		}
	}
	cleanSvg := SanitizeSVG(figSvg)
	if cleanSvg == nil || derefStr(cleanSvg) != derefStr(figSvg) {
		revHash = nil
	}
	var difficulty, assessSrc *string
	hasConflict := false
	mwStatus := "not_applicable"
	for _, q := range picked {
		if difficulty == nil && q.Difficulty != nil {
			difficulty = q.Difficulty
		}
		if assessSrc == nil && q.AssessmentSource != nil {
			assessSrc = q.AssessmentSource
		}
		if q.HasAnswerConflict {
			hasConflict = true
		}
		switch normalizeMathWitnessStatus(q.MathWitnessStatus) {
		case "falsified":
			mwStatus = "falsified"
		case "unverified":
			if mwStatus != "falsified" {
				mwStatus = "unverified"
			}
		case "verified":
			if mwStatus == "not_applicable" {
				mwStatus = "verified"
			}
		}
	}
	hasFig := derefStr(figImg) != "" || cleanSvg != nil || derefStr(figTikz) != "" || figKind != "none"
	normStem, normJSON, normStruct, normLayout := NormalizeChoiceOptions(first.Kind, mergedStem, mergedOptsIn, mergedStruct, optLayout, hasFig)
	normText := buildNormalizedSearchText(normStem, normJSON, normStruct, mergedParts, mergedKP)
	fp := ComputeQuestionFingerprint(first.Kind, normStem, normStruct, normJSON, mergedParts)
	textUnchanged := first.NormalizedText == normText && first.HasEmbedding
	embVec, embSpace := "", ""
	if !textUnchanged && autoEmbed {
		embVec = LocalTextEmbeddingVectorLiteral(normText)
		embSpace = LocalEmbeddingSpace
	}
	return mergedContent{
		resolvedMaxScore: resolvedMaxScore, normStem: normStem, normJSON: normJSON, normStruct: normStruct,
		normLayout: normLayout, mergedParts: mergedParts, mergedAns: mergedAns, mergedAna: mergedAna,
		ansSrc: ansSrc, figKind: figKind, diagramSpec: diagramSpec, cleanSvg: cleanSvg, figTikz: figTikz,
		figCap: figCap, figImg: figImg, figMode: figMode, mergedKP: mergedKP, combinedRubric: combinedRubric,
		fp: fp, normText: normText, textUnchanged: textUnchanged, embVec: embVec, embSpace: embSpace,
		difficulty: difficulty, assessmentSource: assessSrc, reviewedSvgHash: revHash,
		hasAnswerConflict: hasConflict, mathWitnessStatus: mwStatus, mergeDiagnostics: mergeDiagnosticsJSON(picked),
	}, nil
}

func resolveMergedAnswerSource(picked []sqlcgen.ListPaperQuestionsByPaperIDRow) string {
	if len(picked) == 0 {
		return "none"
	}
	allOfficial := true
	hasAIGenerated := false
	hasNone := false
	for _, q := range picked {
		switch q.AnswerSource {
		case "official":
		case "teacher":
			allOfficial = false
		case "ai_generated", "ai_unverified":
			allOfficial = false
			hasAIGenerated = true
		default:
			allOfficial = false
			hasNone = true
		}
	}
	if hasAIGenerated {
		return "ai_generated"
	}
	if hasNone {
		return "none"
	}
	if allOfficial {
		return "official"
	}
	return "teacher"
}

func deduplicateRubricIDs(rubric []RubricItem) {
	rawRubricIDs := make([]string, len(rubric))
	for i, rb := range rubric {
		rawRubricIDs[i] = rb.ID
	}
	allocRubricIDs := allocateUniqueIDs(rawRubricIDs, "r-")
	for i := range rubric {
		rubric[i].ID = allocRubricIDs[i]
	}
}

// Flat questions own their options and figures. Putting these on the parent
// would repeat the first image and mix identically labelled choices.
func asMergedPart(q sqlcgen.ListPaperQuestionsByPaperIDRow, index int) QuestionPart {
	hasFigure := q.FigureSvg != nil || q.FigureImageKey != nil
	stem, _, structured, layout := NormalizeChoiceOptions(q.Kind, q.StemLatex,
		parseStringSlice(q.OptionsJson), parseStructuredOptions(q.StructuredOptions), q.OptionLayout, hasFigure)
	rubric := parseRubricItems(q.Rubric)
	deduplicateRubricIDs(rubric)
	return QuestionPart{
		ID: q.ID, PartNo: fmt.Sprintf("(%d)", index), Kind: q.Kind, MaxScore: q.MaxScore,
		StemLatex: stem, StructuredOptions: structured, OptionLayout: layout,
		AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, Rubric: rubric,
		FigureKind: q.FigureKind, FigureSvg: q.FigureSvg, FigureImageKey: q.FigureImageKey,
	}
}

func sharedPartStem(parts []QuestionPart, smart bool) string {
	const instruction = "完成下列各小问。"
	if !smart || len(parts) < 2 {
		return instruction
	}
	// Lift only a complete, identical prompt followed by matching subquestion markers.
	prefix, _, _ := strings.Cut(parts[0].StemLatex, "\n")
	prefix = strings.TrimSpace(prefix)
	if prefix == "" || !hasBalancedMathDelimiters(prefix) {
		return instruction
	}
	tails := make([]string, len(parts))
	for i, part := range parts {
		tail, ok := strings.CutPrefix(strings.TrimSpace(part.StemLatex), prefix)
		tail = strings.TrimSpace(tail)
		if !ok || !hasMatchingSubMarker(tail, i+1, parsedHierNo{}) || !reBracketSub.MatchString(tail) {
			return instruction
		}
		tails[i] = strings.TrimSpace(reLeadingSubMark.ReplaceAllString(tail, ""))
		if tails[i] == "" {
			return instruction
		}
	}
	for i := range parts {
		parts[i].StemLatex = tails[i]
	}
	return prefix
}
