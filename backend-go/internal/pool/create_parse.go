package pool

import (
	"encoding/json"
	"strings"
)

type createQuestionPayload struct {
	classificationInput
	PoolStatus         OptRaw `json:"poolStatus"`
	Subject            OptRaw `json:"subject"`
	Kind               OptRaw `json:"kind"`
	DefaultMaxScore    OptRaw `json:"defaultMaxScore"`
	StemLatex          OptRaw `json:"stemLatex"`
	OptionsJson        OptRaw `json:"optionsJson"`
	StructuredOptions  OptRaw `json:"structuredOptions"`
	OptionLayout       OptRaw `json:"optionLayout"`
	Parts              OptRaw `json:"parts"`
	AnswerLatex        OptRaw `json:"answerLatex"`
	AnalysisLatex      OptRaw `json:"analysisLatex"`
	AnswerSource       OptRaw `json:"answerSource"`
	FigureKind         OptRaw `json:"figureKind"`
	DiagramSpec        OptRaw `json:"diagramSpec"`
	FigureSvg          OptRaw `json:"figureSvg"`
	FigureTikz         OptRaw `json:"figureTikz"`
	FigureCaption      OptRaw `json:"figureCaption"`
	FigureMode         OptRaw `json:"figureMode"`
	KnowledgePoints    OptRaw `json:"knowledgePoints"`
	Rubric             OptRaw `json:"rubric"`
	VariantOfID        OptRaw `json:"variantOfId"`
	InlineFigure       OptRaw `json:"inlineFigure"`
	OptionFigureImages OptRaw `json:"optionFigureImages"`
	Deduplicate        OptRaw `json:"deduplicate"`
}

type parsedCreateQuestion struct {
	HasPoolStatus      bool
	PoolStatus         string
	Subject            string
	Kind               string
	HasDefaultScore    bool
	DefaultMaxScore    float64
	StemLatex          string
	OptionsJSON        []string
	StructuredOptions  []StructuredOption
	OptionLayout       string
	Parts              []QuestionPart
	AnswerLatex        string
	AnalysisLatex      string
	AnswerSource       string
	FigureKind         string
	DiagramSpec        []byte
	FigureSvg          *string
	FigureTikz         *string
	FigureCaption      *string
	FigureMode         string
	KnowledgePoints    []string
	Rubric             []RubricItem
	VariantOfID        *string
	InlineFigure       *InlineFigureInput
	OptionFigureImages []InlineOptionFigureInput
	Deduplicate        bool
}

func parseCreateQuestionPayload(p createQuestionPayload) (*parsedCreateQuestion, error) {
	out := &parsedCreateQuestion{
		PoolStatus:        "verified",
		Kind:              "written",
		OptionsJSON:       []string{},
		StructuredOptions: []StructuredOption{},
		OptionLayout:      "auto",
		Parts:             []QuestionPart{},
		AnswerSource:      "none",
		FigureKind:        "none",
		FigureMode:        "auto",
		KnowledgePoints:   []string{},
		Rubric:            []RubricItem{},
	}
	if !p.StemLatex.Set || p.StemLatex.Null {
		return nil, errBad("数据校验失败")
	}
	if err := json.Unmarshal(p.StemLatex.Raw, &out.StemLatex); err != nil {
		return nil, errBad("数据校验失败")
	}
	if n, ok := utf16Len(out.StemLatex); !ok || n < 1 || n > 100000 || strings.ContainsRune(out.StemLatex, 0) {
		return nil, errBad("数据校验失败")
	}
	if p.PoolStatus.Set {
		if p.PoolStatus.Null || json.Unmarshal(p.PoolStatus.Raw, &out.PoolStatus) != nil || !validPoolStatus(out.PoolStatus) {
			return nil, errBad("数据校验失败")
		}
		out.HasPoolStatus = true
	}
	if p.Subject.Set {
		if p.Subject.Null || json.Unmarshal(p.Subject.Raw, &out.Subject) != nil || !validSafeText(out.Subject, 200) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.Kind.Set {
		if p.Kind.Null || json.Unmarshal(p.Kind.Raw, &out.Kind) != nil || !validQuestionKind(out.Kind) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.DefaultMaxScore.Set {
		if p.DefaultMaxScore.Null {
			return nil, errBad("数据校验失败")
		}
		v, err := unmarshalFiniteFloat(p.DefaultMaxScore.Raw)
		if err != nil || !validScore(v) {
			return nil, errBad("数据校验失败")
		}
		out.HasDefaultScore = true
		out.DefaultMaxScore = v
	}
	if p.OptionsJson.Set {
		if p.OptionsJson.Null {
			return nil, errBad("数据校验失败")
		}
		arr, err := parseAndValidateStringList(p.OptionsJson.Raw, 40, 100000, false)
		if err != nil {
			return nil, err
		}
		out.OptionsJSON = arr
	}
	if p.StructuredOptions.Set {
		if p.StructuredOptions.Null {
			return nil, errBad("数据校验失败")
		}
		opts, err := parseAndValidateStructuredOptions(p.StructuredOptions.Raw)
		if err != nil {
			return nil, err
		}
		out.StructuredOptions = opts
	}
	if p.OptionLayout.Set {
		if p.OptionLayout.Null || json.Unmarshal(p.OptionLayout.Raw, &out.OptionLayout) != nil || !validOptionLayout(out.OptionLayout) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.Parts.Set {
		if p.Parts.Null {
			return nil, errBad("数据校验失败")
		}
		parts, err := parseAndValidateParts(p.Parts.Raw)
		if err != nil {
			return nil, err
		}
		out.Parts = parts
	}
	if p.AnswerLatex.Set {
		if p.AnswerLatex.Null || json.Unmarshal(p.AnswerLatex.Raw, &out.AnswerLatex) != nil || !validSafeText(out.AnswerLatex, 100000) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.AnalysisLatex.Set {
		if p.AnalysisLatex.Null || json.Unmarshal(p.AnalysisLatex.Raw, &out.AnalysisLatex) != nil || !validSafeText(out.AnalysisLatex, 100000) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.AnswerSource.Set {
		if p.AnswerSource.Null || json.Unmarshal(p.AnswerSource.Raw, &out.AnswerSource) != nil || !validAnswerSource(out.AnswerSource) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.FigureKind.Set {
		if p.FigureKind.Null || json.Unmarshal(p.FigureKind.Raw, &out.FigureKind) != nil || !validFigureKind(out.FigureKind) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.DiagramSpec.Set && !p.DiagramSpec.Null {
		spec, err := validateDiagramSpec(p.DiagramSpec.Raw)
		if err != nil {
			return nil, err
		}
		out.DiagramSpec = spec
	}
	for _, pair := range []struct {
		raw OptRaw
		dst **string
	}{
		{p.FigureSvg, &out.FigureSvg},
		{p.FigureTikz, &out.FigureTikz},
		{p.FigureCaption, &out.FigureCaption},
	} {
		if pair.raw.Set && !pair.raw.Null {
			var s string
			if json.Unmarshal(pair.raw.Raw, &s) != nil || !validSafeText(s, 100000) {
				return nil, errBad("数据校验失败")
			}
			*pair.dst = &s
		}
	}
	if p.FigureMode.Set {
		if p.FigureMode.Null || json.Unmarshal(p.FigureMode.Raw, &out.FigureMode) != nil || !validFigureMode(out.FigureMode) {
			return nil, errBad("数据校验失败")
		}
	}
	if p.KnowledgePoints.Set {
		if p.KnowledgePoints.Null {
			return nil, errBad("数据校验失败")
		}
		kps, err := parseAndValidateStringList(p.KnowledgePoints.Raw, 100, 200, true)
		if err != nil {
			return nil, err
		}
		out.KnowledgePoints = kps
	}
	if p.Rubric.Set {
		if p.Rubric.Null {
			return nil, errBad("数据校验失败")
		}
		r, err := parseAndValidateRubric(p.Rubric.Raw)
		if err != nil {
			return nil, err
		}
		out.Rubric = r
	}
	if p.VariantOfID.Set && !p.VariantOfID.Null {
		var vid string
		if json.Unmarshal(p.VariantOfID.Raw, &vid) != nil || !validateID(vid) {
			return nil, errBad("数据校验失败")
		}
		out.VariantOfID = &vid
	}
	if p.InlineFigure.Set && !p.InlineFigure.Null {
		fig, err := parseAndValidateInlineFigure(p.InlineFigure.Raw)
		if err != nil {
			return nil, err
		}
		out.InlineFigure = fig
	}
	if p.OptionFigureImages.Set && !p.OptionFigureImages.Null {
		optFigs, err := parseAndValidateOptionFigureImages(p.OptionFigureImages.Raw)
		if err != nil {
			return nil, err
		}
		out.OptionFigureImages = optFigs
	}
	if p.Deduplicate.Set {
		if p.Deduplicate.Null || json.Unmarshal(p.Deduplicate.Raw, &out.Deduplicate) != nil {
			return nil, errBad("数据校验失败")
		}
	}
	return out, nil
}
