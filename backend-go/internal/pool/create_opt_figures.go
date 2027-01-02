package pool

import (
	"bytes"
	"encoding/json"
	"strings"
)

func parseAndValidateOptionFigureImages(raw json.RawMessage) ([]InlineOptionFigureInput, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errBad("数据校验失败")
	}
	if trimmed[0] == '[' {
		var rawItems []json.RawMessage
		if err := json.Unmarshal(trimmed, &rawItems); err != nil || rawItems == nil || len(rawItems) > 40 {
			return nil, errBad("数据校验失败")
		}
		out := make([]InlineOptionFigureInput, 0, len(rawItems))
		for _, itemRaw := range rawItems {
			var item struct {
				OptionKey OptRaw `json:"optionKey"`
				PartID    OptRaw `json:"partId"`
				Mime      OptRaw `json:"mime"`
				Data      OptRaw `json:"data"`
			}
			if err := parseStrictJSONObject(itemRaw, &item); err != nil {
				return nil, err
			}
			if !item.OptionKey.Set || item.OptionKey.Null || !item.Data.Set || item.Data.Null {
				return nil, errBad("数据校验失败")
			}
			rawKey, err := parseOptString(item.OptionKey, "")
			if err != nil {
				return nil, err
			}
			optKey, ok := validSafeTrimmed(rawKey, 1, 16)
			if !ok {
				return nil, errBad("数据校验失败")
			}
			var partID *string
			if item.PartID.Set && !item.PartID.Null {
				pid, err := parseOptString(item.PartID, "")
				if err != nil || !validateID(pid) {
					return nil, errBad("数据校验失败")
				}
				partID = &pid
			}
			mimeType := ""
			if item.Mime.Set && !item.Mime.Null {
				m, err := parseOptString(item.Mime, "")
				if err != nil || (m != "image/jpeg" && m != "image/png" && m != "image/webp") {
					return nil, errBad("数据校验失败")
				}
				mimeType = m
			}
			dataStr, err := parseOptString(item.Data, "")
			if err != nil || len(dataStr) < 4 || len(dataStr) > 8_000_000 {
				return nil, errBad("数据校验失败")
			}
			out = append(out, InlineOptionFigureInput{
				OptionKey: strings.ToUpper(optKey),
				PartID:    partID,
				Mime:      mimeType,
				Data:      dataStr,
			})
		}
		return out, nil
	}
	if trimmed[0] == '{' {
		var rawMap map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &rawMap); err != nil || rawMap == nil || len(rawMap) > 40 {
			return nil, errBad("数据校验失败")
		}
		keys := make([]string, 0, len(rawMap))
		for k := range rawMap {
			keys = append(keys, k)
		}
		out := make([]InlineOptionFigureInput, 0, len(keys))
		for _, k := range sortedUnique(keys) {
			optKey, ok := validSafeTrimmed(k, 1, 16)
			if !ok {
				return nil, errBad("数据校验失败")
			}
			val := bytes.TrimSpace(rawMap[k])
			if len(val) == 0 {
				return nil, errBad("数据校验失败")
			}
			switch val[0] {
			case '"':
				var dataStr string
				if err := json.Unmarshal(val, &dataStr); err != nil || len(dataStr) < 4 || len(dataStr) > 8_000_000 {
					return nil, errBad("数据校验失败")
				}
				out = append(out, InlineOptionFigureInput{
					OptionKey: strings.ToUpper(optKey),
					Data:      dataStr,
				})
			case '{':
				fig, err := parseAndValidateInlineFigure(val)
				if err != nil {
					return nil, err
				}
				out = append(out, InlineOptionFigureInput{
					OptionKey: strings.ToUpper(optKey),
					Mime:      fig.Mime,
					Data:      fig.Data,
				})
			default:
				return nil, errBad("数据校验失败")
			}
		}
		return out, nil
	}
	return nil, errBad("数据校验失败")
}

func sanitizeOptFigureSeg(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "OPT"
	}
	return b.String()
}

func mountOptionFigureKeys(
	kind, stemLatex string,
	optionsJSON []string,
	baseStruct []StructuredOption,
	optionLayout string,
	baseParts []QuestionPart,
	optKeyMap map[string]string,
) ([]StructuredOption, []QuestionPart) {
	structOpts := append([]StructuredOption(nil), baseStruct...)
	parts := make([]QuestionPart, len(baseParts))
	for i, p := range baseParts {
		cp := p
		cp.StructuredOptions = append([]StructuredOption(nil), p.StructuredOptions...)
		parts[i] = cp
	}
	if len(optKeyMap) == 0 {
		return structOpts, parts
	}

	var topOptKeys []string
	partOptKeys := make(map[string][]string)
	for slotTag := range optKeyMap {
		sep := strings.Index(slotTag, "::")
		if sep < 0 {
			continue
		}
		pid, okKey := slotTag[:sep], slotTag[sep+2:]
		if pid == "" {
			topOptKeys = append(topOptKeys, okKey)
		} else {
			partOptKeys[pid] = append(partOptKeys[pid], okKey)
		}
	}
	topOptKeys = sortedUnique(topOptKeys)

	if len(topOptKeys) > 0 && len(structOpts) == 0 {
		if len(optionsJSON) > 0 {
			structOpts = normalizeChoiceOptions(choiceNormInput{
				Kind: kind, StemLatex: stemLatex, OptionsJSON: optionsJSON, OptionLayout: optionLayout, HasFigure: true,
			}).StructuredOptions
		} else if kind == "choice" {
			for _, k := range topOptKeys {
				structOpts = append(structOpts, StructuredOption{Key: k})
			}
		}
	}
	attachedTop := make(map[string]bool, len(structOpts))
	for i := range structOpts {
		okKey := strings.ToUpper(strings.TrimSpace(structOpts[i].Key))
		if uk, ok := optKeyMap["::"+okKey]; ok {
			kCopy := uk
			structOpts[i].FigureImageKey = &kCopy
			attachedTop[okKey] = true
		}
	}
	if kind == "choice" {
		for _, okKey := range topOptKeys {
			if !attachedTop[okKey] {
				kCopy := optKeyMap["::"+okKey]
				structOpts = append(structOpts, StructuredOption{Key: okKey, FigureImageKey: &kCopy})
			}
		}
	}

	for pi := range parts {
		attachedPart := make(map[string]bool, len(parts[pi].StructuredOptions))
		for oi := range parts[pi].StructuredOptions {
			okKey := strings.ToUpper(strings.TrimSpace(parts[pi].StructuredOptions[oi].Key))
			if uk, ok := optKeyMap[parts[pi].ID+"::"+okKey]; ok {
				kCopy := uk
				parts[pi].StructuredOptions[oi].FigureImageKey = &kCopy
				attachedPart[okKey] = true
			}
		}
		if parts[pi].Kind == "choice" {
			for _, okKey := range sortedUnique(partOptKeys[parts[pi].ID]) {
				if !attachedPart[okKey] {
					kCopy := optKeyMap[parts[pi].ID+"::"+okKey]
					parts[pi].StructuredOptions = append(parts[pi].StructuredOptions, StructuredOption{Key: okKey, FigureImageKey: &kCopy})
				}
			}
		}
	}
	return structOpts, parts
}
