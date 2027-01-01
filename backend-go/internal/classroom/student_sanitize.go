package classroom

import "encoding/json"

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

func stripPartsAnalysis(raw json.RawMessage) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if string(arr) == "[]" {
		return arr
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(arr, &items); err != nil || items == nil {
		return json.RawMessage("[]")
	}
	emptyStr := json.RawMessage(`""`)
	for _, it := range items {
		it["analysisLatex"] = emptyStr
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
	if showAnswers || len(raw) == 0 {
		return raw
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	if m == nil {
		return raw
	}
	verdict := m["verdict"]
	mask := len(maskCorrectOracle) > 0 && maskCorrectOracle[0]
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
