package classroom

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"

	"golang.org/x/text/unicode/norm"
)

var (
	reSanitizeTextWrap  = regexp.MustCompile(`\\(?:text|mathrm|mathbf|textbf)\s*\{\s*([^{}]*?)\s*\}`)
	reSanitizeProofOnly = regexp.MustCompile(`^(?:证明)?(?:见解析|略|如上|证明略|证明过程略|成立)[。.!！]?$`)
	rePureChoiceLetters = regexp.MustCompile(`^[A-H]{1,4}$`)
)

// Returned feedback still reads the live question bank. Its parts and
// options must not reintroduce private storage keys next to the snapshot.
func withoutFigureKeys(raw json.RawMessage) json.RawMessage {
	return stripFigureFields(raw, false)
}

func withoutHistoricalMedia(raw json.RawMessage) json.RawMessage {
	return stripFigureFields(raw, true)
}

func stripFigureFields(raw json.RawMessage, stripVectors bool) json.RawMessage {
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return json.RawMessage("[]")
	}
	for _, item := range items {
		if stripVectors {
			delete(item, "figureSvg")
			delete(item, "figureTikz")
			delete(item, "figureImageUrl")
		}
		delete(item, "figureKey")
		delete(item, "figureImageKey")
		if opts, ok := item["structuredOptions"]; ok {
			item["structuredOptions"] = stripFigureFields(opts, stripVectors)
		}
	}
	return mustJSON(items)
}

func stripPartsUnverifiedAI(raw json.RawMessage) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if string(arr) == "[]" {
		return arr
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(arr, &items); err != nil || items == nil {
		return json.RawMessage("[]")
	}
	emptyStr := json.RawMessage(`""`)
	emptyArr := json.RawMessage(`[]`)
	for _, it := range items {
		it["analysisLatex"] = emptyStr
		it["answerLatex"] = emptyStr
		it["rubric"] = emptyArr
	}
	return mustJSON(items)
}

func sanitizePartsForStudent(raw json.RawMessage, showAnswers bool) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if showAnswers || string(arr) == "[]" {
		return arr
	}
	var items []map[string]any
	if err := json.Unmarshal(arr, &items); err != nil {
		return json.RawMessage("[]")
	}
	for _, it := range items {
		it["answerLatex"] = ""
		it["analysisLatex"] = ""
		it["rubric"] = []any{}
		for _, k := range []string{"comment", "aiComment", "feedback", "note", "reason"} {
			delete(it, k)
		}
	}
	return mustJSON(items)
}

func sanitizePartResultsForStudent(raw []byte, showAnswers bool) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if showAnswers || string(arr) == "[]" {
		return arr
	}
	var items []map[string]any
	if err := json.Unmarshal(arr, &items); err != nil {
		return json.RawMessage("[]")
	}
	for _, it := range items {
		it["stepScores"] = []any{}
		if _, has := it["comment"]; has {
			it["comment"] = ""
		}
		for _, k := range []string{"aiComment", "feedback", "note", "reason", "answerLatex", "analysisLatex"} {
			delete(it, k)
		}
	}
	return mustJSON(items)
}

func sanitizeCorrectionAiReviewForStudent(raw json.RawMessage, showAnswers bool, maskCorrectOracle ...bool) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	if showAnswers {
		if !bytes.Contains(raw, []byte(`"antiOracle"`)) {
			return raw
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(raw, &m); err != nil || m == nil {
			return raw
		}
		delete(m, "antiOracle")
		return mustJSON(m)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	if m == nil {
		return raw
	}
	verdict := m["verdict"]
	storedAntiOracle, _ := m["antiOracle"].(bool)
	mask := (len(maskCorrectOracle) > 0 && maskCorrectOracle[0]) || storedAntiOracle
	out := map[string]any{
		"verdict":         verdict,
		"summary":         "",
		"missingPoints":   []string{},
		"suggestMastered": false,
		"model":           "",
		"checkedAt":       m["checkedAt"],
	}
	if sm, ok := m["suggestMastered"].(bool); ok {
		out["suggestMastered"] = sm
	}
	if mask && verdict == "correct" {
		out["verdict"] = "partial"
		out["suggestMastered"] = false
	}
	if mdl, ok := m["model"].(string); ok {
		out["model"] = mdl
	}
	return mustJSON(out)
}

func unwrapMathAnswerText(raw string) string {
	s := strings.TrimSpace(norm.NFKC.String(raw))
	for len(s) >= 2 && s[0] == '$' && s[len(s)-1] == '$' {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	if strings.HasPrefix(s, `\(`) && strings.HasSuffix(s, `\)`) {
		s = strings.TrimSpace(s[2 : len(s)-2])
	}
	s = reSanitizeTextWrap.ReplaceAllString(s, "$1")
	return strings.TrimRight(strings.TrimSpace(s), "。.，,；;")
}

func parseBooleanAnswerValue(raw string) (bool, bool) {
	switch strings.ToUpper(unwrapMathAnswerText(raw)) {
	case "对", "正确", "√", "✓", "✔", "TRUE", "T", "YES", "是":
		return true, true
	case "错", "错误", "×", "✗", "✘", "FALSE", "F", "NO", "否":
		return false, true
	default:
		return false, false
	}
}

func parsePureChoiceLetters(raw string) (string, bool) {
	s := unwrapMathAnswerText(raw)
	if s == "" {
		return "", false
	}
	cleaned := strings.NewReplacer(" ", "", "\t", "", ",", "", "，", "", "、", "").Replace(strings.ToUpper(s))
	// Note: "F" is valid both as choice F and boolean False; callers checking choice letters [A-H] also treat F as objective.
	if !rePureChoiceLetters.MatchString(cleaned) && !regexp.MustCompile(`^[A-H]{1,8}$`).MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func isChoiceAnswer1To4(raw string) bool {
	cleaned, ok := parsePureChoiceLetters(raw)
	return ok && rePureChoiceLetters.MatchString(cleaned)
}

func isShortSingleValueObjectiveText(raw string) bool {
	s := unwrapMathAnswerText(raw)
	if s == "" || reSanitizeProofOnly.MatchString(s) || strings.ContainsAny(s, ";；\n") ||
		strings.Contains(s, "证明") || strings.Contains(s, "解：") || strings.Contains(s, "因为") ||
		strings.Contains(s, "所以") || strings.Contains(s, "∵") || strings.Contains(s, "∴") {
		return false
	}
	compact := strings.NewReplacer("$", "", "{", "", "}", "", "\\", "", " ", "", "\t", "").Replace(s)
	return len([]rune(compact)) <= 24
}

func shouldMaskStudentMistakeOracle(
	optLayout string,
	rawOpts, rawStruct, rawParts []byte,
	qKind, qAnswer string,
	qRubric []byte,
	qNo *string,
	rawDraft []byte,
) bool {
	if optLayout == "in_stem_figure" || len(nonEmptyJSONArray(rawOpts)) > 2 || len(nonEmptyJSONArray(rawStruct)) > 2 {
		return true
	}
	k := strings.TrimSpace(qKind)
	hasRubric := hasNonEmptyArray(qRubric)
	hasParts := len(nonEmptyJSONArray(rawParts)) > 2
	if k == "choice" || k == "boolean" || (k == "fill" && !hasRubric) {
		return true
	}
	if _, ok := parseBooleanAnswerValue(qAnswer); ok {
		return true
	}
	if isChoiceAnswer1To4(qAnswer) {
		return true
	}
	if !hasRubric && !hasParts && isShortSingleValueObjectiveText(qAnswer) {
		return true
	}
	if !hasRubric && !hasParts && strings.TrimSpace(qAnswer) == "" && len(rawDraft) > 0 && qNo != nil && strings.TrimSpace(*qNo) != "" {
		if ds := parseDraftStandard(rawDraft); ds != nil {
			normNo := normalizeQuestionNo(*qNo)
			for _, dq := range ds.Questions {
				if normalizeQuestionNo(dq.No) != normNo {
					continue
				}
				dk := strings.TrimSpace(dq.Kind)
				dqHasRubric := hasNonEmptyArray(dq.Rubric)
				if dk == "choice" || dk == "boolean" || (dk == "fill" && !dqHasRubric) {
					return true
				}
				if _, ok := parseBooleanAnswerValue(dq.AnswerLatex); ok {
					return true
				}
				if isChoiceAnswer1To4(dq.AnswerLatex) {
					return true
				}
				if !dqHasRubric && isShortSingleValueObjectiveText(dq.AnswerLatex) {
					return true
				}
			}
		}
	}
	return false
}
