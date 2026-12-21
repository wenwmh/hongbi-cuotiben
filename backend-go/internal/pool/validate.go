package pool

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
)

func validPoolStatus(s string) bool {
	return s == "verified" || s == "candidate" || s == "incomplete"
}

func validQuestionKind(s string) bool {
	return s == "choice" || s == "boolean" || s == "fill" || s == "written"
}

func validOptionLayout(s string) bool {
	switch s {
	case "auto", "inline-4", "grid-2", "list", "in_stem_figure":
		return true
	default:
		return false
	}
}

func validAnswerSource(s string) bool {
	switch s {
	case "official", "ai_generated", "teacher", "none":
		return true
	default:
		return false
	}
}

func validFigureKind(s string) bool {
	switch s {
	case "none", "geometry", "function_plot", "chart", "circuit", "illustration":
		return true
	default:
		return false
	}
}

func validFigureMode(s string) bool {
	return s == "auto" || s == "image" || s == "svg"
}

func validScore(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 100000
}

func parseStrictJSONObject(raw json.RawMessage, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errBad("数据校验失败")
	}
	return nil
}

func parseAndValidateStringList(raw json.RawMessage, maxItems, maxItemLen int, requireTrimmedNonEmpty bool) ([]string, error) {
	var arr []string
	if err := json.Unmarshal(raw, &arr); err != nil || arr == nil {
		return nil, errBad("数据校验失败")
	}
	if len(arr) > maxItems {
		return nil, errBad("数据校验失败")
	}
	out := make([]string, len(arr))
	for i, s := range arr {
		if requireTrimmedNonEmpty {
			t, ok := validSafeTrimmed(s, 1, maxItemLen)
			if !ok {
				return nil, errBad("数据校验失败")
			}
			out[i] = t
		} else {
			if !validSafeText(s, maxItemLen) {
				return nil, errBad("数据校验失败")
			}
			out[i] = s
		}
	}
	return out, nil
}

func parseAndValidateRubric(raw json.RawMessage) ([]RubricItem, error) {
	var rawItems []json.RawMessage
	if err := json.Unmarshal(raw, &rawItems); err != nil || rawItems == nil || len(rawItems) > 30 {
		return nil, errBad("数据校验失败")
	}
	seen := make(map[string]struct{}, len(rawItems))
	out := make([]RubricItem, 0, len(rawItems))
	for _, r := range rawItems {
		var item struct {
			ID     *string  `json:"id"`
			Step   *string  `json:"step"`
			Points *float64 `json:"points"`
			Rule   *string  `json:"rule"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if item.ID == nil || !validateID(*item.ID) || item.Step == nil || item.Points == nil || !validScore(*item.Points) {
			return nil, errBad("数据校验失败")
		}
		if _, dup := seen[*item.ID]; dup {
			return nil, errBad("采分点 ID 不可重复")
		}
		seen[*item.ID] = struct{}{}
		step, ok := validSafeTrimmed(*item.Step, 1, 400)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		rule := ""
		if item.Rule != nil {
			if !validSafeText(*item.Rule, 1000) {
				return nil, errBad("数据校验失败")
			}
			rule = *item.Rule
		}
		out = append(out, RubricItem{ID: *item.ID, Step: step, Points: *item.Points, Rule: rule})
	}
	return out, nil
}

func parseAndValidateStructuredOptions(raw json.RawMessage) ([]StructuredOption, error) {
	var rawItems []json.RawMessage
	if err := json.Unmarshal(raw, &rawItems); err != nil || rawItems == nil || len(rawItems) > 20 {
		return nil, errBad("数据校验失败")
	}
	out := make([]StructuredOption, 0, len(rawItems))
	for _, r := range rawItems {
		var item struct {
			Key            *string `json:"key"`
			ContentLatex   *string `json:"contentLatex"`
			FigureSvg      *string `json:"figureSvg"`
			FigureImageKey *string `json:"figureImageKey"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if item.Key == nil {
			return nil, errBad("数据校验失败")
		}
		key, ok := validSafeTrimmed(*item.Key, 1, 16)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		content := ""
		if item.ContentLatex != nil {
			if !validSafeText(*item.ContentLatex, 100000) {
				return nil, errBad("数据校验失败")
			}
			content = *item.ContentLatex
		}
		if item.FigureSvg != nil && !validSafeText(*item.FigureSvg, 100000) {
			return nil, errBad("数据校验失败")
		}
		if item.FigureImageKey != nil && strings.ContainsRune(*item.FigureImageKey, 0) {
			return nil, errBad("数据校验失败")
		}
		out = append(out, StructuredOption{
			Key:            key,
			ContentLatex:   content,
			FigureSvg:      item.FigureSvg,
			FigureImageKey: item.FigureImageKey,
		})
	}
	return out, nil
}

func parseAndValidateParts(raw json.RawMessage) ([]QuestionPart, error) {
	var rawItems []json.RawMessage
	if err := json.Unmarshal(raw, &rawItems); err != nil || rawItems == nil || len(rawItems) > 20 {
		return nil, errBad("数据校验失败")
	}
	seenIDs := make(map[string]struct{}, len(rawItems))
	seenNos := make(map[string]struct{}, len(rawItems))
	out := make([]QuestionPart, 0, len(rawItems))
	for _, r := range rawItems {
		var item struct {
			ID                *string         `json:"id"`
			PartNo            *string         `json:"partNo"`
			Kind              *string         `json:"kind"`
			MaxScore          *float64        `json:"maxScore"`
			StemLatex         *string         `json:"stemLatex"`
			StructuredOptions json.RawMessage `json:"structuredOptions"`
			OptionLayout      *string         `json:"optionLayout"`
			AnswerLatex       *string         `json:"answerLatex"`
			AnalysisLatex     *string         `json:"analysisLatex"`
			Rubric            json.RawMessage `json:"rubric"`
			FigureSvg         *string         `json:"figureSvg"`
			FigureImageKey    *string         `json:"figureImageKey"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if item.ID == nil || !validateID(*item.ID) || item.PartNo == nil || item.MaxScore == nil || !validScore(*item.MaxScore) || item.StemLatex == nil {
			return nil, errBad("数据校验失败")
		}
		partNo, ok := validSafeTrimmed(*item.PartNo, 1, 64)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		if _, dup := seenIDs[*item.ID]; dup {
			return nil, errBad("小问 ID 或小问编号不可重复")
		}
		normNo := NormalizeQuestionNo(partNo)
		if _, dup := seenNos[normNo]; dup {
			return nil, errBad("小问 ID 或小问编号不可重复")
		}
		seenIDs[*item.ID] = struct{}{}
		seenNos[normNo] = struct{}{}

		stemLen, ok := utf16Len(*item.StemLatex)
		if !ok || stemLen < 1 || stemLen > 100000 || strings.ContainsRune(*item.StemLatex, 0) {
			return nil, errBad("数据校验失败")
		}
		kind := "written"
		if item.Kind != nil {
			if !validQuestionKind(*item.Kind) {
				return nil, errBad("数据校验失败")
			}
			kind = *item.Kind
		}
		layout := "auto"
		if item.OptionLayout != nil {
			if !validOptionLayout(*item.OptionLayout) {
				return nil, errBad("数据校验失败")
			}
			layout = *item.OptionLayout
		}
		opts := []StructuredOption{}
		if len(bytes.TrimSpace(item.StructuredOptions)) > 0 {
			var err error
			opts, err = parseAndValidateStructuredOptions(item.StructuredOptions)
			if err != nil {
				return nil, err
			}
		}
		rubric := []RubricItem{}
		if len(bytes.TrimSpace(item.Rubric)) > 0 {
			var err error
			rubric, err = parseAndValidateRubric(item.Rubric)
			if err != nil {
				return nil, err
			}
		}
		ans, ana := "", ""
		if item.AnswerLatex != nil {
			if !validSafeText(*item.AnswerLatex, 100000) {
				return nil, errBad("数据校验失败")
			}
			ans = *item.AnswerLatex
		}
		if item.AnalysisLatex != nil {
			if !validSafeText(*item.AnalysisLatex, 100000) {
				return nil, errBad("数据校验失败")
			}
			ana = *item.AnalysisLatex
		}
		if item.FigureSvg != nil && !validSafeText(*item.FigureSvg, 100000) {
			return nil, errBad("数据校验失败")
		}
		if item.FigureImageKey != nil && strings.ContainsRune(*item.FigureImageKey, 0) {
			return nil, errBad("数据校验失败")
		}
		out = append(out, QuestionPart{
			ID: *item.ID, PartNo: partNo, Kind: kind, MaxScore: *item.MaxScore,
			StemLatex: *item.StemLatex, StructuredOptions: opts, OptionLayout: layout,
			AnswerLatex: ans, AnalysisLatex: ana, Rubric: rubric,
			FigureSvg: item.FigureSvg, FigureImageKey: item.FigureImageKey,
		})
	}
	return out, nil
}

func validateDiagramSpec(raw json.RawMessage) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, errBad("数据校验失败")
	}
	re, err := json.Marshal(obj)
	if err != nil || len(re) > 32000 {
		return nil, errBad("绘图规格过大")
	}
	return re, nil
}

func parseAndValidateInlineFigure(raw json.RawMessage) (*InlineFigureInput, error) {
	var in InlineFigureInput
	if err := parseStrictJSONObject(raw, &in); err != nil {
		return nil, err
	}
	if in.Mime != "image/jpeg" && in.Mime != "image/png" && in.Mime != "image/webp" {
		return nil, errBad("数据校验失败")
	}
	if len(in.Data) < 4 || len(in.Data) > 8_000_000 {
		return nil, errBad("数据校验失败")
	}
	return &in, nil
}
