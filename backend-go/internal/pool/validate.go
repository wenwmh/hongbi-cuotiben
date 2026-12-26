package pool

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"reflect"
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

func strictStructJSONKeys(dst any) map[string]struct{} {
	t := reflect.TypeOf(dst)
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	keys := make(map[string]struct{}, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name := strings.Split(tag, ",")[0]
		if name == "" {
			name = f.Name
		}
		keys[name] = struct{}{}
	}
	return keys
}

func parseStrictJSONObject(raw json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errBad("数据校验失败")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return errBad("数据校验失败")
	}
	allowed := strictStructJSONKeys(dst)
	for k := range obj {
		if _, ok := allowed[k]; !ok {
			return errBad("数据校验失败")
		}
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errBad("数据校验失败")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errBad("数据校验失败")
	}
	return nil
}

func parseOptString(o OptRaw, defaultVal string) (string, error) {
	if !o.Set {
		return defaultVal, nil
	}
	if o.Null {
		return "", errBad("数据校验失败")
	}
	var s string
	if err := json.Unmarshal(o.Raw, &s); err != nil {
		return "", errBad("数据校验失败")
	}
	return s, nil
}

func parseNullableString(o OptRaw) (*string, error) {
	if !o.Set || o.Null {
		return nil, nil
	}
	var s string
	if err := json.Unmarshal(o.Raw, &s); err != nil {
		return nil, errBad("数据校验失败")
	}
	return &s, nil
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
			ID     OptRaw `json:"id"`
			Step   OptRaw `json:"step"`
			Points OptRaw `json:"points"`
			Rule   OptRaw `json:"rule"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if !item.ID.Set || item.ID.Null || !item.Step.Set || item.Step.Null || !item.Points.Set || item.Points.Null {
			return nil, errBad("数据校验失败")
		}
		id, err := parseOptString(item.ID, "")
		if err != nil || !validateID(id) {
			return nil, errBad("数据校验失败")
		}
		rawStep, err := parseOptString(item.Step, "")
		if err != nil {
			return nil, err
		}
		pts, err := unmarshalFiniteFloat(item.Points.Raw)
		if err != nil || !validScore(pts) {
			return nil, errBad("数据校验失败")
		}
		if _, dup := seen[id]; dup {
			return nil, errBad("采分点 ID 不可重复")
		}
		seen[id] = struct{}{}
		step, ok := validSafeTrimmed(rawStep, 1, 400)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		rule, err := parseOptString(item.Rule, "")
		if err != nil || !validSafeText(rule, 1000) {
			return nil, errBad("数据校验失败")
		}
		out = append(out, RubricItem{ID: id, Step: step, Points: pts, Rule: rule})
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
			Key            OptRaw `json:"key"`
			ContentLatex   OptRaw `json:"contentLatex"`
			FigureSvg      OptRaw `json:"figureSvg"`
			FigureImageKey OptRaw `json:"figureImageKey"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if !item.Key.Set || item.Key.Null {
			return nil, errBad("数据校验失败")
		}
		rawKey, err := parseOptString(item.Key, "")
		if err != nil {
			return nil, err
		}
		key, ok := validSafeTrimmed(rawKey, 1, 16)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		content, err := parseOptString(item.ContentLatex, "")
		if err != nil || !validSafeText(content, 100000) {
			return nil, errBad("数据校验失败")
		}
		figSvg, err := parseNullableString(item.FigureSvg)
		if err != nil || (figSvg != nil && !validSafeText(*figSvg, 100000)) {
			return nil, errBad("数据校验失败")
		}
		figKey, err := parseNullableString(item.FigureImageKey)
		if err != nil || (figKey != nil && strings.ContainsRune(*figKey, 0)) {
			return nil, errBad("数据校验失败")
		}
		out = append(out, StructuredOption{
			Key:            key,
			ContentLatex:   content,
			FigureSvg:      figSvg,
			FigureImageKey: figKey,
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
			ID                OptRaw `json:"id"`
			PartNo            OptRaw `json:"partNo"`
			Kind              OptRaw `json:"kind"`
			MaxScore          OptRaw `json:"maxScore"`
			StemLatex         OptRaw `json:"stemLatex"`
			StructuredOptions OptRaw `json:"structuredOptions"`
			OptionLayout      OptRaw `json:"optionLayout"`
			AnswerLatex       OptRaw `json:"answerLatex"`
			AnalysisLatex     OptRaw `json:"analysisLatex"`
			Rubric            OptRaw `json:"rubric"`
			FigureKind        OptRaw `json:"figureKind"`
			FigureSvg         OptRaw `json:"figureSvg"`
			FigureImageKey    OptRaw `json:"figureImageKey"`
		}
		if err := parseStrictJSONObject(r, &item); err != nil {
			return nil, err
		}
		if !item.ID.Set || item.ID.Null || !item.PartNo.Set || item.PartNo.Null ||
			!item.MaxScore.Set || item.MaxScore.Null || !item.StemLatex.Set || item.StemLatex.Null {
			return nil, errBad("数据校验失败")
		}
		id, err := parseOptString(item.ID, "")
		if err != nil || !validateID(id) {
			return nil, errBad("数据校验失败")
		}
		rawPartNo, err := parseOptString(item.PartNo, "")
		if err != nil {
			return nil, err
		}
		partNo, ok := validSafeTrimmed(rawPartNo, 1, 64)
		if !ok {
			return nil, errBad("数据校验失败")
		}
		maxScore, err := unmarshalFiniteFloat(item.MaxScore.Raw)
		if err != nil || !validScore(maxScore) {
			return nil, errBad("数据校验失败")
		}
		if _, dup := seenIDs[id]; dup {
			return nil, errBad("小问 ID 或小问编号不可重复")
		}
		normNo := NormalizeQuestionNo(partNo)
		if _, dup := seenNos[normNo]; dup {
			return nil, errBad("小问 ID 或小问编号不可重复")
		}
		seenIDs[id] = struct{}{}
		seenNos[normNo] = struct{}{}

		stemLatex, err := parseOptString(item.StemLatex, "")
		if err != nil {
			return nil, err
		}
		if stemLen, ok := utf16Len(stemLatex); !ok || stemLen < 1 || stemLen > 100000 || strings.ContainsRune(stemLatex, 0) {
			return nil, errBad("数据校验失败")
		}
		figureKind, err := parseOptString(item.FigureKind, "")
		if err != nil || (item.FigureKind.Set && !validFigureKind(figureKind)) {
			return nil, errBad("数据校验失败")
		}
		kind, err := parseOptString(item.Kind, "written")
		if err != nil || !validQuestionKind(kind) {
			return nil, errBad("数据校验失败")
		}
		layout, err := parseOptString(item.OptionLayout, "auto")
		if err != nil || !validOptionLayout(layout) {
			return nil, errBad("数据校验失败")
		}
		opts := []StructuredOption{}
		if item.StructuredOptions.Set {
			if item.StructuredOptions.Null {
				return nil, errBad("数据校验失败")
			}
			if opts, err = parseAndValidateStructuredOptions(item.StructuredOptions.Raw); err != nil {
				return nil, err
			}
		}
		rubric := []RubricItem{}
		if item.Rubric.Set {
			if item.Rubric.Null {
				return nil, errBad("数据校验失败")
			}
			if rubric, err = parseAndValidateRubric(item.Rubric.Raw); err != nil {
				return nil, err
			}
		}
		ans, err := parseOptString(item.AnswerLatex, "")
		if err != nil || !validSafeText(ans, 100000) {
			return nil, errBad("数据校验失败")
		}
		ana, err := parseOptString(item.AnalysisLatex, "")
		if err != nil || !validSafeText(ana, 100000) {
			return nil, errBad("数据校验失败")
		}
		figSvg, err := parseNullableString(item.FigureSvg)
		if err != nil || (figSvg != nil && !validSafeText(*figSvg, 100000)) {
			return nil, errBad("数据校验失败")
		}
		figKey, err := parseNullableString(item.FigureImageKey)
		if err != nil || (figKey != nil && strings.ContainsRune(*figKey, 0)) {
			return nil, errBad("数据校验失败")
		}
		out = append(out, QuestionPart{
			ID: id, PartNo: partNo, Kind: kind, MaxScore: maxScore,
			StemLatex: stemLatex, StructuredOptions: opts, OptionLayout: layout,
			AnswerLatex: ans, AnalysisLatex: ana, Rubric: rubric,
			FigureKind: figureKind, FigureSvg: figSvg, FigureImageKey: figKey,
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
