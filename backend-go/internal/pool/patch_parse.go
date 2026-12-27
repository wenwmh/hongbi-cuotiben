package pool

import (
	"encoding/json"
	"strings"
)

type updateQuestionPayload struct {
	classificationInput
	EditMode          OptRaw `json:"editMode"`
	RebindPaperItemID OptRaw `json:"rebindPaperItemId"`
	ExpectedUpdatedAt OptRaw `json:"expectedUpdatedAt"`
	PoolStatus        OptRaw `json:"poolStatus"`
	Subject           OptRaw `json:"subject"`
	Kind              OptRaw `json:"kind"`
	DefaultMaxScore   OptRaw `json:"defaultMaxScore"`
	StemLatex         OptRaw `json:"stemLatex"`
	OptionsJson       OptRaw `json:"optionsJson"`
	StructuredOptions OptRaw `json:"structuredOptions"`
	OptionLayout      OptRaw `json:"optionLayout"`
	Parts             OptRaw `json:"parts"`
	AnswerLatex       OptRaw `json:"answerLatex"`
	AnalysisLatex     OptRaw `json:"analysisLatex"`
	AnswerSource      OptRaw `json:"answerSource"`
	FigureKind        OptRaw `json:"figureKind"`
	DiagramSpec       OptRaw `json:"diagramSpec"`
	FigureSvg         OptRaw `json:"figureSvg"`
	FigureTikz        OptRaw `json:"figureTikz"`
	FigureCaption     OptRaw `json:"figureCaption"`
	FigureMode        OptRaw `json:"figureMode"`
	KnowledgePoints   OptRaw `json:"knowledgePoints"`
	Rubric            OptRaw `json:"rubric"`
	InlineFigure      OptRaw `json:"inlineFigure"`
}

type parsedUpdateQuestion struct {
	classificationInput
	EditMode          string
	RebindPaperItemID string
	ExpectedUpdatedAt string

	HasPoolStatus        bool
	PoolStatus           string
	HasSubject           bool
	Subject              string
	HasKind              bool
	Kind                 string
	HasDefaultMaxScore   bool
	DefaultMaxScore      float64
	HasStemLatex         bool
	StemLatex            string
	HasOptionsJSON       bool
	OptionsJSON          []string
	HasStructuredOptions bool
	StructuredOptions    []StructuredOption
	HasOptionLayout      bool
	OptionLayout         string
	HasParts             bool
	Parts                []QuestionPart
	HasAnswerLatex       bool
	AnswerLatex          string
	HasAnalysisLatex     bool
	AnalysisLatex        string
	HasAnswerSource      bool
	AnswerSource         string
	HasFigureKind        bool
	FigureKind           string
	HasDiagramSpec       bool
	DiagramSpec          []byte
	HasFigureSvg         bool
	FigureSvg            *string
	HasFigureTikz        bool
	FigureTikz           *string
	HasFigureCaption     bool
	FigureCaption        *string
	HasFigureMode        bool
	FigureMode           string
	HasKnowledgePoints   bool
	KnowledgePoints      []string
	HasRubric            bool
	Rubric               []RubricItem
	HasInlineFigure      bool
	InlineFigureNull     bool
	InlineFigure         *InlineFigureInput
}

func parseUpdateQuestionPayload(p updateQuestionPayload) (*parsedUpdateQuestion, error) {
	out := &parsedUpdateQuestion{EditMode: "errata"}
	out.classificationInput = p.classificationInput
	hasChange := p.classificationInput != (classificationInput{})

	if p.EditMode.Set {
		if p.EditMode.Null || json.Unmarshal(p.EditMode.Raw, &out.EditMode) != nil ||
			(out.EditMode != "errata" && out.EditMode != "fork_variant") {
			return nil, errBad("数据校验失败")
		}
	}
	if p.RebindPaperItemID.Set {
		if p.RebindPaperItemID.Null || json.Unmarshal(p.RebindPaperItemID.Raw, &out.RebindPaperItemID) != nil || !validateID(out.RebindPaperItemID) {
			return nil, errBad("数据校验失败")
		}
	}
	if out.EditMode == "errata" && out.RebindPaperItemID != "" {
		return nil, errBad("原地勘误模式不支持指定重绑试卷槽位，请切换为 fork_variant 模式")
	}
	if p.ExpectedUpdatedAt.Set {
		if p.ExpectedUpdatedAt.Null || json.Unmarshal(p.ExpectedUpdatedAt.Raw, &out.ExpectedUpdatedAt) != nil {
			return nil, errBad("数据校验失败")
		}
		if _, ok := parseISOExpected(out.ExpectedUpdatedAt); !ok {
			return nil, errBad("数据校验失败")
		}
	}

	if p.PoolStatus.Set {
		if p.PoolStatus.Null || json.Unmarshal(p.PoolStatus.Raw, &out.PoolStatus) != nil || !validPoolStatus(out.PoolStatus) {
			return nil, errBad("数据校验失败")
		}
		out.HasPoolStatus, hasChange = true, true
	}
	if p.Subject.Set {
		if p.Subject.Null || json.Unmarshal(p.Subject.Raw, &out.Subject) != nil || !validSafeText(out.Subject, 200) {
			return nil, errBad("数据校验失败")
		}
		out.HasSubject, hasChange = true, true
	}
	if p.Kind.Set {
		if p.Kind.Null || json.Unmarshal(p.Kind.Raw, &out.Kind) != nil || !validQuestionKind(out.Kind) {
			return nil, errBad("数据校验失败")
		}
		out.HasKind, hasChange = true, true
	}
	if p.DefaultMaxScore.Set {
		if p.DefaultMaxScore.Null {
			return nil, errBad("数据校验失败")
		}
		v, err := unmarshalFiniteFloat(p.DefaultMaxScore.Raw)
		if err != nil || !validScore(v) {
			return nil, errBad("数据校验失败")
		}
		out.HasDefaultMaxScore, out.DefaultMaxScore, hasChange = true, v, true
	}
	if p.StemLatex.Set {
		if p.StemLatex.Null || json.Unmarshal(p.StemLatex.Raw, &out.StemLatex) != nil {
			return nil, errBad("数据校验失败")
		}
		if n, ok := utf16Len(out.StemLatex); !ok || n < 1 || n > 100000 || strings.ContainsRune(out.StemLatex, 0) {
			return nil, errBad("数据校验失败")
		}
		out.HasStemLatex, hasChange = true, true
	}
	if p.OptionsJson.Set {
		if p.OptionsJson.Null {
			return nil, errBad("数据校验失败")
		}
		arr, err := parseAndValidateStringList(p.OptionsJson.Raw, 40, 100000, false)
		if err != nil {
			return nil, err
		}
		out.HasOptionsJSON, out.OptionsJSON, hasChange = true, arr, true
	}
	if p.StructuredOptions.Set {
		if p.StructuredOptions.Null {
			return nil, errBad("数据校验失败")
		}
		opts, err := parseAndValidateStructuredOptions(p.StructuredOptions.Raw)
		if err != nil {
			return nil, err
		}
		out.HasStructuredOptions, out.StructuredOptions, hasChange = true, opts, true
	}
	if p.OptionLayout.Set {
		if p.OptionLayout.Null || json.Unmarshal(p.OptionLayout.Raw, &out.OptionLayout) != nil || !validOptionLayout(out.OptionLayout) {
			return nil, errBad("数据校验失败")
		}
		out.HasOptionLayout, hasChange = true, true
	}
	if p.Parts.Set {
		if p.Parts.Null {
			return nil, errBad("数据校验失败")
		}
		parts, err := parseAndValidateParts(p.Parts.Raw)
		if err != nil {
			return nil, err
		}
		out.HasParts, out.Parts, hasChange = true, parts, true
	}
	if p.AnswerLatex.Set {
		if p.AnswerLatex.Null || json.Unmarshal(p.AnswerLatex.Raw, &out.AnswerLatex) != nil || !validSafeText(out.AnswerLatex, 100000) {
			return nil, errBad("数据校验失败")
		}
		out.HasAnswerLatex, hasChange = true, true
	}
	if p.AnalysisLatex.Set {
		if p.AnalysisLatex.Null || json.Unmarshal(p.AnalysisLatex.Raw, &out.AnalysisLatex) != nil || !validSafeText(out.AnalysisLatex, 100000) {
			return nil, errBad("数据校验失败")
		}
		out.HasAnalysisLatex, hasChange = true, true
	}
	if p.AnswerSource.Set {
		if p.AnswerSource.Null || json.Unmarshal(p.AnswerSource.Raw, &out.AnswerSource) != nil || !validAnswerSource(out.AnswerSource) {
			return nil, errBad("数据校验失败")
		}
		out.HasAnswerSource, hasChange = true, true
	}
	if p.FigureKind.Set {
		if p.FigureKind.Null || json.Unmarshal(p.FigureKind.Raw, &out.FigureKind) != nil || !validFigureKind(out.FigureKind) {
			return nil, errBad("数据校验失败")
		}
		out.HasFigureKind, hasChange = true, true
	}
	if p.DiagramSpec.Set {
		out.HasDiagramSpec, hasChange = true, true
		if !p.DiagramSpec.Null {
			spec, err := validateDiagramSpec(p.DiagramSpec.Raw)
			if err != nil {
				return nil, err
			}
			out.DiagramSpec = spec
		}
	}
	for _, pair := range []struct {
		raw OptRaw
		set *bool
		dst **string
	}{
		{p.FigureSvg, &out.HasFigureSvg, &out.FigureSvg},
		{p.FigureTikz, &out.HasFigureTikz, &out.FigureTikz},
		{p.FigureCaption, &out.HasFigureCaption, &out.FigureCaption},
	} {
		if pair.raw.Set {
			*pair.set, hasChange = true, true
			if !pair.raw.Null {
				var s string
				if json.Unmarshal(pair.raw.Raw, &s) != nil || !validSafeText(s, 100000) {
					return nil, errBad("数据校验失败")
				}
				*pair.dst = &s
			}
		}
	}
	if p.FigureMode.Set {
		if p.FigureMode.Null || json.Unmarshal(p.FigureMode.Raw, &out.FigureMode) != nil || !validFigureMode(out.FigureMode) {
			return nil, errBad("数据校验失败")
		}
		out.HasFigureMode, hasChange = true, true
	}
	if p.KnowledgePoints.Set {
		if p.KnowledgePoints.Null {
			return nil, errBad("数据校验失败")
		}
		kps, err := parseAndValidateStringList(p.KnowledgePoints.Raw, 100, 200, true)
		if err != nil {
			return nil, err
		}
		out.HasKnowledgePoints, out.KnowledgePoints, hasChange = true, kps, true
	}
	if p.Rubric.Set {
		if p.Rubric.Null {
			return nil, errBad("数据校验失败")
		}
		r, err := parseAndValidateRubric(p.Rubric.Raw)
		if err != nil {
			return nil, err
		}
		out.HasRubric, out.Rubric, hasChange = true, r, true
	}
	if p.InlineFigure.Set {
		out.HasInlineFigure, hasChange = true, true
		if p.InlineFigure.Null {
			out.InlineFigureNull = true
		} else {
			fig, err := parseAndValidateInlineFigure(p.InlineFigure.Raw)
			if err != nil {
				return nil, err
			}
			out.InlineFigure = fig
		}
	}

	if !hasChange {
		return nil, errBad("请提供至少一项需要修改的字段")
	}
	return out, nil
}
