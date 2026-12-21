package papers

import (
	"fmt"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type mergedContent struct {
	resolvedMaxScore float64
	normStem         string
	normJSON         []string
	normStruct       []StructuredOption
	normLayout       string
	mergedParts      []QuestionPart
	mergedAns        string
	mergedAna        string
	ansSrc           string
	figKind          string
	diagramSpec      []byte
	cleanSvg         *string
	figTikz          *string
	figCap           *string
	figImg           *string
	figMode          string
	mergedKP         []string
	combinedRubric   []RubricItem
	fp               string
	normText         string
	textUnchanged    bool
	embVec           string
	embSpace         string
}

func buildMergedContent(
	picked []sqlcgen.ListPaperQuestionsByPaperIDRow,
	req mergePaperQuestionsRequest,
	autoEmbed bool,
) (mergedContent, error) {
	first := picked[0]
	var combinedRubric []RubricItem
	var combinedOpts []string
	kpSeen := make(map[string]bool)
	var mergedKP []string
	var rawScoreSum float64
	for _, q := range picked {
		combinedRubric = append(combinedRubric, parseRubricItems(q.Rubric)...)
		combinedOpts = append(combinedOpts, parseStringSlice(q.OptionsJson)...)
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
	rawRubricIDs := make([]string, len(combinedRubric))
	for i, rb := range combinedRubric {
		rawRubricIDs[i] = rb.ID
	}
	allocRubricIDs := allocateUniqueIDs(rawRubricIDs, "r-")
	for i := range combinedRubric {
		combinedRubric[i].ID = allocRubricIDs[i]
	}

	resolvedMaxScore := math.Round(rawScoreSum*100) / 100
	if req.MaxScore != nil {
		resolvedMaxScore = math.Round(*req.MaxScore*100) / 100
	}
	useSmart := req.DedupSharedStem == nil || *req.DedupSharedStem
	var mergedStem, mergedAns, mergedAna string
	if useSmart {
		stemItems := make([]struct{ No, StemLatex string }, len(picked))
		ansItems := make([]struct{ No, Text string }, len(picked))
		anaItems := make([]struct{ No, Text string }, len(picked))
		for i, q := range picked {
			stemItems[i] = struct{ No, StemLatex string }{q.No, q.StemLatex}
			ansItems[i] = struct{ No, Text string }{q.No, q.AnswerLatex}
			anaItems[i] = struct{ No, Text string }{q.No, q.AnalysisLatex}
		}
		mergedStem = MergeQuestionStemsSmart(stemItems)
		mergedAns = MergeSubquestionBlocksSmart(ansItems, "\n")
		mergedAna = MergeSubquestionBlocksSmart(anaItems, "\n\n")
	} else {
		var sParts, aParts, nParts []string
		for _, q := range picked {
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

	anyHasParts := false
	for _, q := range picked {
		if len(parseQuestionParts(q.Parts)) > 0 {
			anyHasParts = true
			break
		}
	}
	mergedParts := []QuestionPart{}
	if anyHasParts {
		for _, q := range picked {
			ps := parseQuestionParts(q.Parts)
			if len(ps) > 0 {
				mergedParts = append(mergedParts, ps...)
			} else {
				mergedParts = append(mergedParts, QuestionPart{
					ID: q.ID, PartNo: q.No, Kind: q.Kind, MaxScore: q.MaxScore, StemLatex: q.StemLatex,
					StructuredOptions: parseStructuredOptions(q.StructuredOptions), OptionLayout: q.OptionLayout,
					AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, Rubric: parseRubricItems(q.Rubric),
					FigureSvg: q.FigureSvg, FigureImageKey: q.FigureImageKey,
				})
			}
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
	}

	ansSrc, figKind, figMode := "none", "none", first.FigureMode
	var figImg, figSvg, figTikz, figCap *string
	var diagramSpec []byte
	for _, q := range picked {
		if ansSrc == "none" && q.AnswerSource != "none" {
			ansSrc = q.AnswerSource
		}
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
		}
		if figTikz == nil && q.FigureTikz != nil {
			figTikz = q.FigureTikz
		}
		if figCap == nil && q.FigureCaption != nil {
			figCap = q.FigureCaption
		}
	}
	if figKind == "none" {
		for _, q := range picked {
			if q.FigureKind != "none" {
				figKind = q.FigureKind
				break
			}
		}
	}
	var mergedStruct []StructuredOption
	var mergedOptsIn []string
	optLayout := "auto"
	if first.Kind == "choice" {
		mergedOptsIn = combinedOpts
		optLayout = first.OptionLayout
		for _, q := range picked {
			mergedStruct = append(mergedStruct, parseStructuredOptions(q.StructuredOptions)...)
		}
		if len(mergedStruct) > 20 {
			mergedStruct = mergedStruct[:20]
		}
	}
	cleanSvg := SanitizeSVG(figSvg)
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
	}, nil
}
