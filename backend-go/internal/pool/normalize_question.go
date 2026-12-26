package pool

import (
	"encoding/json"
	"strings"
)

type normalizedQuestionContent struct {
	StemLatex          string
	OptionsJSON        []string
	StructuredOptions  []StructuredOption
	OptionLayout       string
	Parts              []QuestionPart
	FigureSvg          *string
	NormalizedText     string
	ContentFingerprint string
}

type normalizeQuestionInput struct {
	Kind              string
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions []StructuredOption
	OptionLayout      string
	Parts             []QuestionPart
	FigureKind        string
	FigureSvg         *string
	FigureTikz        *string
	FigureImageKey    *string
	KnowledgePoints   []string
}

func normalizeQuestionContent(in normalizeQuestionInput) normalizedQuestionContent {
	sanitizedFigSVG := SanitizeSVG(in.FigureSvg)
	hasFig := (in.FigureImageKey != nil && strings.TrimSpace(*in.FigureImageKey) != "") ||
		sanitizedFigSVG != nil ||
		(in.FigureTikz != nil && strings.TrimSpace(*in.FigureTikz) != "") ||
		(in.FigureKind != "" && in.FigureKind != "none")

	normChoice := normalizeChoiceOptions(choiceNormInput{
		Kind:              in.Kind,
		StemLatex:         in.StemLatex,
		OptionsJSON:       in.OptionsJSON,
		StructuredOptions: in.StructuredOptions,
		OptionLayout:      in.OptionLayout,
		HasFigure:         hasFig,
	})

	sanitizedOpts := make([]StructuredOption, len(normChoice.StructuredOptions))
	for i, opt := range normChoice.StructuredOptions {
		opt.FigureSvg = SanitizeSVG(opt.FigureSvg)
		sanitizedOpts[i] = opt
	}

	normParts := make([]QuestionPart, len(in.Parts))
	for i, p := range in.Parts {
		pSVG := SanitizeSVG(p.FigureSvg)
		pHasFig := (p.FigureImageKey != nil && strings.TrimSpace(*p.FigureImageKey) != "") || pSVG != nil
		normP := normalizeChoiceOptions(choiceNormInput{
			Kind:              p.Kind,
			StemLatex:         p.StemLatex,
			StructuredOptions: p.StructuredOptions,
			OptionLayout:      p.OptionLayout,
			HasFigure:         pHasFig,
		})
		pOpts := make([]StructuredOption, len(normP.StructuredOptions))
		for j, opt := range normP.StructuredOptions {
			opt.FigureSvg = SanitizeSVG(opt.FigureSvg)
			pOpts[j] = opt
		}
		rubric := p.Rubric
		if rubric == nil {
			rubric = []RubricItem{}
		}
		normParts[i] = QuestionPart{
			FigureKind:        p.FigureKind,
			ID:                p.ID,
			PartNo:            p.PartNo,
			Kind:              p.Kind,
			MaxScore:          p.MaxScore,
			StemLatex:         normP.StemLatex,
			StructuredOptions: pOpts,
			OptionLayout:      normP.OptionLayout,
			AnswerLatex:       p.AnswerLatex,
			AnalysisLatex:     p.AnalysisLatex,
			Rubric:            rubric,
			FigureSvg:         pSVG,
			FigureImageKey:    p.FigureImageKey,
		}
	}

	searchPieces := make([]string, 0, 1+len(normChoice.OptionsJSON)+len(sanitizedOpts)+len(normParts)*2)
	addPiece := func(s string) {
		if strings.TrimSpace(s) != "" {
			searchPieces = append(searchPieces, s)
		}
	}
	addPiece(normChoice.StemLatex)
	for _, s := range normChoice.OptionsJSON {
		addPiece(s)
	}
	for _, o := range sanitizedOpts {
		addPiece(o.ContentLatex)
	}
	for _, p := range normParts {
		addPiece(p.StemLatex)
		for _, o := range p.StructuredOptions {
			addPiece(o.ContentLatex)
		}
	}

	normText := NormalizeLatexForSearch(strings.Join(searchPieces, " "), in.KnowledgePoints)
	fp := ComputeQuestionFingerprint(in.Kind, normChoice.StemLatex, sanitizedOpts, normChoice.OptionsJSON, normParts)

	return normalizedQuestionContent{
		StemLatex:          normChoice.StemLatex,
		OptionsJSON:        normChoice.OptionsJSON,
		StructuredOptions:  sanitizedOpts,
		OptionLayout:       normChoice.OptionLayout,
		Parts:              normParts,
		FigureSvg:          sanitizedFigSVG,
		NormalizedText:     normText,
		ContentFingerprint: fp,
	}
}

func validateNormalizedContent(norm normalizedQuestionContent) error {
	if len(norm.StemLatex) == 0 {
		return errBad("数据校验失败")
	}
	if len(norm.StructuredOptions) > 20 {
		return errBad("数据校验失败")
	}
	for _, p := range norm.Parts {
		if len(p.StemLatex) == 0 || len(p.StructuredOptions) > 20 || !validQuestionKind(p.Kind) {
			return errBad("数据校验失败")
		}
	}
	return nil
}

// SameQuestionSolution matches packages/schema/src/index.ts sameQuestionSolution.
func SameQuestionSolution(
	leftAns, leftAna string, leftParts []QuestionPart,
	rightAns, rightAna string, rightParts []QuestionPart,
) bool {
	clean := func(s string) string {
		s = strings.TrimSpace(s)
		s = strings.ReplaceAll(s, "\r\n", "\n")
		return strings.ReplaceAll(s, "\r", "\n")
	}
	if clean(leftAns) != clean(rightAns) || clean(leftAna) != clean(rightAna) {
		return false
	}
	if len(leftParts) != len(rightParts) {
		return false
	}
	for i := range leftParts {
		if clean(leftParts[i].AnswerLatex) != clean(rightParts[i].AnswerLatex) ||
			clean(leftParts[i].AnalysisLatex) != clean(rightParts[i].AnalysisLatex) {
			return false
		}
	}
	return true
}

// questionVersion computes the 64-char SHA-256 content version matching apps/api/src/questions.ts.
func questionVersion(q PoolQuestionView) string {
	type versionPayload struct {
		ID                 string             `json:"id"`
		OwnerID            string             `json:"ownerId"`
		PoolStatus         string             `json:"poolStatus"`
		Subject            string             `json:"subject"`
		Kind               string             `json:"kind"`
		DefaultMaxScore    float64            `json:"defaultMaxScore"`
		StemLatex          string             `json:"stemLatex"`
		OptionsJson        []string           `json:"optionsJson"`
		StructuredOptions  []StructuredOption `json:"structuredOptions"`
		OptionLayout       string             `json:"optionLayout"`
		Parts              []QuestionPart     `json:"parts"`
		AnswerLatex        string             `json:"answerLatex"`
		AnalysisLatex      string             `json:"analysisLatex"`
		AnswerSource       string             `json:"answerSource"`
		FigureKind         string             `json:"figureKind"`
		DiagramSpec        json.RawMessage    `json:"diagramSpec"`
		FigureSvg          *string            `json:"figureSvg"`
		FigureTikz         *string            `json:"figureTikz"`
		FigureCaption      *string            `json:"figureCaption"`
		FigureImageKey     *string            `json:"figureImageKey"`
		FigureMode         string             `json:"figureMode"`
		KnowledgePoints    []string           `json:"knowledgePoints"`
		Rubric             []RubricItem       `json:"rubric"`
		ContentFingerprint string             `json:"contentFingerprint"`
		VariantOfID        *string            `json:"variantOfId"`
		CreatedAt          string             `json:"createdAt"`
	}
	diag := q.DiagramSpec
	if len(diag) == 0 {
		diag = json.RawMessage("null")
	}
	raw, _ := marshalJSONNoEscapeHTML(versionPayload{
		ID: q.ID, OwnerID: q.OwnerID, PoolStatus: q.PoolStatus, Subject: q.Subject,
		Kind: q.Kind, DefaultMaxScore: q.DefaultMaxScore, StemLatex: q.StemLatex,
		OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
		OptionLayout: q.OptionLayout, Parts: q.Parts, AnswerLatex: q.AnswerLatex,
		AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource,
		FigureKind: q.FigureKind, DiagramSpec: diag, FigureSvg: q.FigureSvg,
		FigureTikz: q.FigureTikz, FigureCaption: q.FigureCaption,
		FigureImageKey: q.FigureImageKey, FigureMode: q.FigureMode,
		KnowledgePoints: q.KnowledgePoints, Rubric: q.Rubric,
		ContentFingerprint: q.ContentFingerprint, VariantOfID: q.VariantOfID,
		CreatedAt: q.CreatedAt,
	})
	return sha256HexBytes(raw)
}
