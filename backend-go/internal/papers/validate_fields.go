package papers

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
)

func isValidAnswerSource(v string) bool {
	switch v {
	case "official", "ai_generated", "teacher", "none":
		return true
	default:
		return false
	}
}

func isValidFigureKind(v string) bool {
	switch v {
	case "none", "geometry", "function_plot", "chart", "circuit", "illustration":
		return true
	default:
		return false
	}
}

func isValidFigureMode(v string) bool {
	switch v {
	case "auto", "image", "svg":
		return true
	default:
		return false
	}
}

func isValidOptionLayout(v string) bool {
	switch v {
	case "auto", "inline-4", "grid-2", "list", "in_stem_figure":
		return true
	default:
		return false
	}
}

func validateScore(v float64) error {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 100000 {
		return errBadRequest("数据校验失败")
	}
	return nil
}

func validateNoNul(s string) error {
	if strings.ContainsRune(s, 0) {
		return errBadRequest("不允许包含 NUL 字符")
	}
	return nil
}

// marshalNoEscapeHTML encodes JSON without escaping '<', '>', '&', matching JS JSON.stringify.
func marshalNoEscapeHTML(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b
}

func validatePartScoresOverride(m map[string]float64) error {
	for k, v := range m {
		if !validIDRe.MatchString(k) {
			return errBadRequest("数据校验失败")
		}
		if err := validateScore(v); err != nil {
			return err
		}
	}
	return nil
}

func validateOptionsJSON(items []string) error {
	if len(items) > 40 {
		return errBadRequest("数据校验失败")
	}
	for _, s := range items {
		if err := validateNoNul(s); err != nil {
			return err
		}
	}
	return nil
}

func nonNilParts(in []QuestionPart) []QuestionPart {
	if in == nil {
		return []QuestionPart{}
	}
	return in
}

func validateStructuredOptions(items []StructuredOption) error {
	if len(items) > 20 {
		return errBadRequest("数据校验失败")
	}
	for _, o := range items {
		k := strings.TrimSpace(o.Key)
		if k == "" || len([]rune(k)) > 16 || strings.ContainsRune(k, 0) {
			return errBadRequest("数据校验失败")
		}
		if err := validateNoNul(o.ContentLatex); err != nil {
			return err
		}
		if o.FigureSvg != nil {
			if err := validateNoNul(*o.FigureSvg); err != nil {
				return err
			}
		}
		if o.FigureImageKey != nil {
			if err := validateNoNul(*o.FigureImageKey); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateRubric(items []RubricItem) ([]RubricItem, error) {
	if items == nil {
		return []RubricItem{}, nil
	}
	if len(items) > 30 {
		return nil, errBadRequest("数据校验失败")
	}
	seen := make(map[string]bool, len(items))
	out := make([]RubricItem, len(items))
	for i, it := range items {
		if !validIDRe.MatchString(it.ID) || seen[it.ID] {
			return nil, errBadRequest("数据校验失败")
		}
		seen[it.ID] = true
		step := strings.TrimSpace(it.Step)
		if step == "" || len([]rune(step)) > 400 || strings.ContainsRune(step, 0) {
			return nil, errBadRequest("数据校验失败")
		}
		if err := validateScore(it.Points); err != nil {
			return nil, err
		}
		if len([]rune(it.Rule)) > 1000 || strings.ContainsRune(it.Rule, 0) {
			return nil, errBadRequest("数据校验失败")
		}
		out[i] = RubricItem{
			ID:     it.ID,
			Step:   step,
			Points: it.Points,
			Rule:   it.Rule,
		}
	}
	return out, nil
}

func validateKnowledgePoints(items []string) ([]string, error) {
	if items == nil {
		return []string{}, nil
	}
	if len(items) > 100 {
		return nil, errBadRequest("数据校验失败")
	}
	out := make([]string, len(items))
	for i, kp := range items {
		t := strings.TrimSpace(kp)
		if t == "" || len([]rune(t)) > 200 || strings.ContainsRune(t, 0) {
			return nil, errBadRequest("数据校验失败")
		}
		out[i] = t
	}
	return out, nil
}

func validateDiagramSpec(raw json.RawMessage) ([]byte, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return nil, nil
	}
	if t[0] != '{' {
		return nil, errBadRequest("数据校验失败")
	}
	var obj map[string]any
	if err := json.Unmarshal(t, &obj); err != nil || obj == nil {
		return nil, errBadRequest("数据校验失败")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, t); err != nil {
		return nil, errBadRequest("数据校验失败")
	}
	if compact.Len() > 32000 {
		return nil, errBadRequest("绘图规格过大")
	}
	return compact.Bytes(), nil
}

func sanitizePartsSVG(parts []QuestionPart) {
	for i := range parts {
		parts[i].FigureSvg = SanitizeSVG(parts[i].FigureSvg)
		for j := range parts[i].StructuredOptions {
			parts[i].StructuredOptions[j].FigureSvg = SanitizeSVG(parts[i].StructuredOptions[j].FigureSvg)
		}
	}
}

// normalizeAndValidateParts enforces @hongbi/schema questionPart (z.strictObject) compatibility,
// guarantees non-nil slices (never SQL JSONB 'null'), and sanitizes all sub-question SVGs.
func normalizeAndValidateParts(in []QuestionPart) ([]QuestionPart, error) {
	if in == nil {
		return []QuestionPart{}, nil
	}
	if len(in) > 20 {
		return nil, errBadRequest("数据校验失败")
	}
	seenIDs := make(map[string]bool, len(in))
	seenNos := make(map[string]bool, len(in))
	out := make([]QuestionPart, len(in))
	for i, p := range in {
		if !validIDRe.MatchString(p.ID) || seenIDs[p.ID] {
			return nil, errBadRequest("数据校验失败")
		}
		seenIDs[p.ID] = true

		partNo := strings.TrimSpace(p.PartNo)
		if partNo == "" || len([]rune(partNo)) > 64 || strings.ContainsRune(partNo, 0) {
			return nil, errBadRequest("数据校验失败")
		}
		normNo := NormalizeQuestionNo(partNo)
		if seenNos[normNo] {
			return nil, errBadRequest("小问 ID 或小问编号不可重复")
		}
		seenNos[normNo] = true

		kind := p.Kind
		if kind == "" {
			kind = "written"
		}
		if !isValidQuestionKind(kind) {
			return nil, errBadRequest("数据校验失败")
		}
		if err := validateScore(p.MaxScore); err != nil {
			return nil, err
		}
		if strings.TrimSpace(p.StemLatex) == "" || strings.ContainsRune(p.StemLatex, 0) {
			return nil, errBadRequest("数据校验失败")
		}
		if err := validateNoNul(p.AnswerLatex); err != nil {
			return nil, err
		}
		if err := validateNoNul(p.AnalysisLatex); err != nil {
			return nil, err
		}
		if p.FigureSvg != nil {
			if err := validateNoNul(*p.FigureSvg); err != nil {
				return nil, err
			}
		}

		if err := validateOptionsJSON(p.OptionsJson); err != nil {
			return nil, err
		}
		if p.FigureKind != "" && !isValidFigureKind(p.FigureKind) {
			return nil, errBadRequest("数据校验失败")
		}
		optLayout := p.OptionLayout
		if optLayout == "" {
			optLayout = "auto"
		}
		if !isValidOptionLayout(optLayout) {
			return nil, errBadRequest("数据校验失败")
		}

		sOpts := make([]StructuredOption, 0, len(p.StructuredOptions))
		if len(p.StructuredOptions) > 0 {
			if err := validateStructuredOptions(p.StructuredOptions); err != nil {
				return nil, err
			}
			for _, o := range p.StructuredOptions {
				sOpts = append(sOpts, StructuredOption{
					Key:            strings.TrimSpace(o.Key),
					ContentLatex:   o.ContentLatex,
					FigureSvg:      SanitizeSVG(o.FigureSvg),
					FigureImageKey: strPtr(strings.TrimSpace(derefStr(o.FigureImageKey))),
				})
			}
		}

		rubric, err := validateRubric(p.Rubric)
		if err != nil {
			return nil, err
		}

		out[i] = QuestionPart{
			OptionsJson:       p.OptionsJson,
			FigureKind:        p.FigureKind,
			ID:                p.ID,
			PartNo:            partNo,
			Kind:              kind,
			MaxScore:          p.MaxScore,
			StemLatex:         p.StemLatex,
			StructuredOptions: sOpts,
			OptionLayout:      optLayout,
			AnswerLatex:       p.AnswerLatex,
			AnalysisLatex:     p.AnalysisLatex,
			Rubric:            rubric,
			FigureSvg:         SanitizeSVG(p.FigureSvg),
			FigureImageKey:    strPtr(strings.TrimSpace(derefStr(p.FigureImageKey))),
		}
	}
	sanitizePartsSVG(out)
	return out, nil
}
