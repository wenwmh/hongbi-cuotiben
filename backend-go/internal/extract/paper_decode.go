package extract

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

type rawOptInput struct {
	Key            string          `json:"key"`
	ContentLatex   string          `json:"contentLatex"`
	FigureSvg      *string         `json:"figureSvg"`
	FigureImageKey *string         `json:"figureImageKey"`
	FigureBBox     json.RawMessage `json:"figure_bbox"`
	FigureBBoxAlt  json.RawMessage `json:"figureBbox"`
	FigurePage     any             `json:"figure_page"`
	FigurePageAlt  any             `json:"figurePage"`
	FigureKind     string          `json:"figureKind"`
	DiagramSpec    map[string]any  `json:"diagramSpec"`
}

type rawPartInput struct {
	ID                string          `json:"id"`
	PartNo            string          `json:"partNo"`
	Kind              string          `json:"kind"`
	MaxScore          float64         `json:"maxScore"`
	StemLatex         string          `json:"stemLatex"`
	StructuredOptions []rawOptInput   `json:"structuredOptions"`
	OptionLayout      string          `json:"optionLayout"`
	AnswerLatex       string          `json:"answerLatex"`
	AnalysisLatex     string          `json:"analysisLatex"`
	Rubric            json.RawMessage `json:"rubric"`
	FigureSvg         *string         `json:"figureSvg"`
	FigureImageKey    *string         `json:"figureImageKey"`
	FigureBBox        json.RawMessage `json:"figure_bbox"`
	FigureBBoxAlt     json.RawMessage `json:"figureBbox"`
	FigurePage        any             `json:"figure_page"`
	FigurePageAlt     any             `json:"figurePage"`
	FigureKind        string          `json:"figureKind"`
	DiagramSpec       map[string]any  `json:"diagramSpec"`
}

type rawExtractedQuestion struct {
	No                string           `json:"no"`
	Kind              string           `json:"kind"`
	MaxScore          *float64         `json:"maxScore"`
	StemLatex         string           `json:"stemLatex"`
	OptionsJson       []string         `json:"optionsJson"`
	StructuredOptions []rawOptInput    `json:"structuredOptions"`
	OptionLayout      string           `json:"optionLayout"`
	Parts             []rawPartInput   `json:"parts"`
	AnswerLatex       string           `json:"answerLatex"`
	AnalysisLatex     string           `json:"analysisLatex"`
	AnswerSource      string           `json:"answerSource"`
	FigureKind        string           `json:"figureKind"`
	DiagramSpec       map[string]any   `json:"diagramSpec"`
	FigureSvg         *string          `json:"figureSvg"`
	FigureTikz        *string          `json:"figureTikz"`
	FigureCaption     *string          `json:"figureCaption"`
	FigureMode        string           `json:"figureMode"`
	KnowledgePoints   []string         `json:"knowledgePoints"`
	Rubric            []map[string]any `json:"rubric"`
	Page              any              `json:"page"`
	StemPage          any              `json:"stem_page"`
	StemPageAlt       any              `json:"stemPage"`
	FigurePage        any              `json:"figure_page"`
	FigurePageAlt     any              `json:"figurePage"`
	FigureBBox        json.RawMessage  `json:"figure_bbox"`
	FigureBBoxAlt     json.RawMessage  `json:"figureBbox"`
}

func extractPaperOutputSchema() map[string]any {
	bboxSchema := map[string]any{
		"type":     []string{"array", "null"},
		"items":    map[string]any{"type": "number"},
		"minItems": 4,
		"maxItems": 4,
	}
	pageSchema := map[string]any{"type": []string{"integer", "null"}, "minimum": 1, "maximum": 200}
	optSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"key":          map[string]any{"type": "string"},
			"contentLatex": map[string]any{"type": "string"},
			"figure_bbox":  bboxSchema,
			"figure_page":  pageSchema,
			"figureKind":   map[string]any{"type": "string"},
		},
		"required": []string{"key"},
	}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"questions": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"no":                map[string]any{"type": "string"},
						"kind":              map[string]any{"type": "string", "enum": []string{"choice", "boolean", "fill", "written"}},
						"maxScore":          map[string]any{"type": "number", "description": "按卷面印刷分值填写，无标分且无可分摊的印刷总分时，母题和小问均填 0，禁止估分。"},
						"page":              pageSchema,
						"figure_page":       pageSchema,
						"figure_bbox":       bboxSchema,
						"figureKind":        map[string]any{"type": "string", "enum": []string{"none", "geometry", "function_plot", "chart", "circuit", "illustration"}},
						"figureCaption":     map[string]any{"type": []string{"string", "null"}},
						"stemLatex":         map[string]any{"type": "string"},
						"optionsJson":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
						"structuredOptions": map[string]any{"type": "array", "items": optSchema},
						"optionLayout":      map[string]any{"type": "string", "enum": []string{"auto", "inline-4", "grid-2", "list", "in_stem_figure"}},
						"parts":             map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"answerLatex":       map[string]any{"type": "string"},
						"analysisLatex":     map[string]any{"type": "string"},
						"answerSource":      map[string]any{"type": "string", "enum": []string{"official", "ai_generated", "teacher", "none"}},
						"knowledgePoints":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
						"rubric":            map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
					},
					"required": []string{"no", "stemLatex"},
				},
			},
		},
		"required": []string{"questions"},
	}
}

func parseOptionalPage(vals ...any) *int {
	for _, v := range vals {
		if v == nil {
			continue
		}
		switch x := v.(type) {
		case float64:
			n := int(x)
			if float64(n) == x && n >= 1 && n <= 200 {
				return &n
			}
		case int:
			if x >= 1 && x <= 200 {
				n := x
				return &n
			}
		case string:
			if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil && n >= 1 && n <= 200 {
				return &n
			}
		}
	}
	return nil
}

func parseOptionalBBox(raws ...json.RawMessage) *[4]float64 {
	for _, raw := range raws {
		if len(raw) == 0 || string(raw) == "null" {
			continue
		}
		var arr []float64
		if err := json.Unmarshal(raw, &arr); err != nil || len(arr) != 4 {
			continue
		}
		if arr[0] < 0 || arr[1] < 0 || arr[2] > 1000 || arr[3] > 1000 || arr[2] <= arr[0]+10 || arr[3] <= arr[1]+10 {
			continue
		}
		box := [4]float64{arr[0], arr[1], arr[2], arr[3]}
		return &box
	}
	return nil
}

func decodeExtractedWindowQuestions(raw any, windowPages []agent.PageImage, hasOfficialRefs bool) ([]ExtractedQuestionRow, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var env struct {
		Questions []rawExtractedQuestion `json:"questions"`
	}
	if err := json.Unmarshal(b, &env); err != nil {
		return nil, fmt.Errorf("提取结果 JSON 结构无效: %w", err)
	}
	if len(env.Questions) == 0 {
		return nil, errors.New("questions 数组不能为空")
	}
	allowed := make(map[int]struct{}, len(windowPages))
	for _, p := range windowPages {
		allowed[p.Page] = struct{}{}
	}
	singlePage := 0
	if len(windowPages) == 1 {
		singlePage = windowPages[0].Page
	}

	out := make([]ExtractedQuestionRow, 0, len(env.Questions))
	for idx, rq := range env.Questions {
		no := normalizeQuestionNoField(rq.No, idx)
		stem := sanitizeSafeTrimmed(rq.StemLatex, 40_000)
		if stem == "" {
			return nil, fmt.Errorf("第 %s 题缺少 stemLatex", no)
		}
		stemPage := parseOptionalPage(rq.Page, rq.StemPage, rq.StemPageAlt)
		if stemPage == nil && singlePage > 0 {
			sp := singlePage
			stemPage = &sp
		}
		figPage := parseOptionalPage(rq.FigurePage, rq.FigurePageAlt)
		rawFigPage := figPage
		if figPage == nil {
			figPage = stemPage
		}
		figBBox := parseOptionalBBox(rq.FigureBBox, rq.FigureBBoxAlt)
		if figBBox != nil && figPage == nil && singlePage > 0 {
			p := singlePage
			figPage = &p
		}

		structOpts := make([]figures.StructuredOption, 0, len(rq.StructuredOptions))
		var optFigs []ExtractedOptionFigureMeta
		for _, ro := range rq.StructuredOptions {
			if len(structOpts) >= maxZodStructuredOpts {
				break
			}
			normOpt, ok := normalizeStructuredOptionItem(ro.Key, ro.ContentLatex, ro.FigureSvg, nil)
			if !ok {
				continue
			}
			structOpts = append(structOpts, normOpt)
			if ob := parseOptionalBBox(ro.FigureBBox, ro.FigureBBoxAlt); ob != nil {
				op := parseOptionalPage(ro.FigurePage, ro.FigurePageAlt)
				if op == nil {
					op = figPage
				}
				optFigs = append(optFigs, ExtractedOptionFigureMeta{
					OptionKey:       normOpt.Key,
					FigureBBox:      ob,
					FigurePage:      op,
					RawReportedPage: op,
					FigureKind:      normalizeFigureKind(ro.FigureKind, true),
					DiagramSpec:     clampDiagramSpec(ro.DiagramSpec),
				})
			}
		}
		optsJson := rq.OptionsJson
		if len(optsJson) == 0 && len(structOpts) > 0 {
			for _, o := range structOpts {
				if o.ContentLatex != "" {
					optsJson = append(optsJson, o.Key+". "+o.ContentLatex)
				} else {
					optsJson = append(optsJson, o.Key+".")
				}
			}
		}
		if len(structOpts) == 0 && len(optsJson) > 0 {
			structOpts = normalizeStructuredOptionsSlice(ParseStructuredOptionsFromLines(optsJson))
		}

		rawParts := make([]figures.QuestionPart, 0, len(rq.Parts))
		var partFigs []ExtractedPartFigureMeta
		for pIdx, rp := range rq.Parts {
			if pIdx >= maxZodQuestionParts {
				break
			}
			pid := strings.TrimSpace(rp.ID)
			if !reZodValidID.MatchString(pid) {
				pid = fmt.Sprintf("part_%d", pIdx+1)
			}
			pNo := sanitizeSafeTrimmed(rp.PartNo, 64)
			if pNo == "" {
				pNo = fmt.Sprintf("(%d)", pIdx+1)
			}
			pStructOpts := make([]figures.StructuredOption, 0, len(rp.StructuredOptions))
			pOwnPage := parseOptionalPage(rp.FigurePage, rp.FigurePageAlt)
			if pOwnPage == nil {
				pOwnPage = figPage
			}
			for _, ro := range rp.StructuredOptions {
				if len(pStructOpts) >= maxZodStructuredOpts {
					break
				}
				normOpt, ok := normalizeStructuredOptionItem(ro.Key, ro.ContentLatex, ro.FigureSvg, nil)
				if !ok {
					continue
				}
				pStructOpts = append(pStructOpts, normOpt)
				if ob := parseOptionalBBox(ro.FigureBBox, ro.FigureBBoxAlt); ob != nil {
					op := parseOptionalPage(ro.FigurePage, ro.FigurePageAlt)
					if op == nil {
						op = pOwnPage
					}
					optFigs = append(optFigs, ExtractedOptionFigureMeta{
						OptionKey: normOpt.Key, PartID: pid, PartNo: pNo,
						FigureBBox: ob, FigurePage: op, RawReportedPage: op,
						FigureKind:  normalizeFigureKind(ro.FigureKind, true),
						DiagramSpec: clampDiagramSpec(ro.DiagramSpec),
					})
				}
			}
			pb := parseOptionalBBox(rp.FigureBBox, rp.FigureBBoxAlt)
			if pb != nil {
				partFigs = append(partFigs, ExtractedPartFigureMeta{
					PartID: pid, PartNo: pNo, FigureBBox: pb,
					FigurePage: pOwnPage, RawReportedPage: pOwnPage,
					FigureKind:  normalizeFigureKind(rp.FigureKind, true),
					DiagramSpec: clampDiagramSpec(rp.DiagramSpec),
				})
			}
			partFigKind := ""
			if strings.TrimSpace(rp.FigureKind) != "" {
				partFigKind = normalizeFigureKind(rp.FigureKind, true)
			} else if pb != nil {
				partFigKind = normalizeFigureKind("", true)
			}
			rawParts = append(rawParts, figures.QuestionPart{
				FigureKind: partFigKind,
				ID:         pid, PartNo: pNo, Kind: normalizeQuestionKind(rp.Kind, len(pStructOpts)),
				MaxScore: clampZodScore(rp.MaxScore), StemLatex: strings.TrimSpace(rp.StemLatex),
				StructuredOptions: pStructOpts, OptionLayout: normalizeOptionLayout(rp.OptionLayout),
				AnswerLatex: strings.TrimSpace(rp.AnswerLatex), AnalysisLatex: strings.TrimSpace(rp.AnalysisLatex),
				Rubric: normalizeRubricJSON(rp.Rubric), FigureSvg: rp.FigureSvg,
			})
		}
		parts := normalizeQuestionPartsSlice(rawParts)

		score := 0.0
		if rq.MaxScore != nil && *rq.MaxScore >= 0 {
			score = *rq.MaxScore
		}
		if len(parts) > 0 {
			var sum float64
			for _, p := range parts {
				sum += p.MaxScore
			}
			if sum > 0 && score == 0 {
				score = sum
			}
		}

		hasFig := figBBox != nil || rq.FigureSvg != nil || rq.DiagramSpec != nil || (rq.FigureKind != "" && rq.FigureKind != "none")
		figKind := normalizeFigureKind(rq.FigureKind, hasFig)
		figMode := normalizeFigureMode(rq.FigureMode, figKind)
		ansSrc := normalizeAnswerSource(rq.AnswerSource, rq.AnswerLatex, rq.AnalysisLatex, parts, hasOfficialRefs)
		var allText []string
		allText = append(allText, stem)
		allText = append(allText, optsJson...)
		for _, p := range parts {
			allText = append(allText, p.StemLatex)
		}
		if optsJson == nil {
			optsJson = []string{}
		}
		kps := normalizeKnowledgePoints(rq.KnowledgePoints)
		rubric := normalizeRubric(rq.Rubric)
		// Model-generated point allocations cannot establish a printed score.
		if score == 0 {
			rubric = []map[string]any{}
			for i := range parts {
				parts[i].Rubric = json.RawMessage("[]")
			}
		}
		diagSpec := clampDiagramSpec(rq.DiagramSpec)
		normText := agent.NormalizeLatexForSearch(strings.Join(allText, " "), kps)

		var evidencePages []int
		if stemPage != nil {
			evidencePages = []int{*stemPage}
		} else if len(windowPages) > 0 {
			for _, wp := range windowPages {
				evidencePages = append(evidencePages, wp.Page)
			}
		}

		row := ExtractedQuestionRow{
			No: no, Kind: normalizeQuestionKind(rq.Kind, len(optsJson)), MaxScore: clampZodScore(score),
			StemLatex: stem, OptionsJson: optsJson, StructuredOptions: structOpts,
			OptionLayout: normalizeOptionLayout(rq.OptionLayout), Parts: parts,
			AnswerLatex: strings.TrimSpace(rq.AnswerLatex), AnalysisLatex: strings.TrimSpace(rq.AnalysisLatex),
			AnswerSource: ansSrc, AnswerEvidencePages: evidencePages, FigureKind: figKind, DiagramSpec: diagSpec,
			FigureSvg: rq.FigureSvg, FigureTikz: rq.FigureTikz, FigureCaption: rq.FigureCaption,
			FigureMode: figMode, KnowledgePoints: kps, Rubric: rubric, NormalizedText: normText,
			StemPage: stemPage, FigureBBox: figBBox, FigurePage: figPage, RawReportedFigurePage: rawFigPage,
			OptionFigures: optFigs, PartFigures: partFigs,
		}
		ReconcileExtractedScoreConservation(&row)
		out = append(out, row)
	}
	if err := ValidateExtractedWindowPages(out, allowed); err != nil {
		return nil, err
	}
	return out, nil
}
