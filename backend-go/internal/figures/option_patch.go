package figures

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

type entityFigurePatch struct {
	figureKind        string
	diagramSpec       []byte
	figureSvg         *string
	figureTikz        *string
	figureCaption     *string
	figureImageKey    *string
	figureMode        string
	structuredOptions []byte
	optionsJSON       []byte
	optionLayout      string
	parts             []byte
}

func buildEntityPatch(
	kind, figureKind string,
	diagramSpec []byte,
	figureSvg, figureTikz, figureCaption, figureImageKey *string,
	figureMode string,
	structuredOptionsRaw, optionsJSONRaw []byte,
	optionLayout string,
	partsRaw []byte,
	req figureMutationReq,
	addRetired func(*string),
) (*entityFigurePatch, error) {
	// Recheck under the question lock in case its kind changed during the crop.
	if (req.Mode == modeRecropStem || req.Mode == modeRecropOption) && figurepolicy.VectorOnly(figureKind) {
		return nil, assets.ErrConflict("数理配图仅允许矢量重绘")
	}
	patch := &entityFigurePatch{
		figureKind:        figureKind,
		diagramSpec:       diagramSpec,
		figureSvg:         figureSvg,
		figureTikz:        figureTikz,
		figureCaption:     figureCaption,
		figureImageKey:    figureImageKey,
		figureMode:        figureMode,
		structuredOptions: nonEmptyJSONArray(structuredOptionsRaw),
		optionsJSON:       nonEmptyJSONArray(optionsJSONRaw),
		optionLayout:      nonEmptyString(optionLayout, "auto"),
		parts:             nonEmptyJSONArray(partsRaw),
	}

	switch req.Mode {
	case modeRecropStem:
		addRetired(figureImageKey)
		nextKey := req.NextKey
		patch.figureImageKey = &nextKey
		patch.figureMode = "image"
		return patch, nil

	case modeClearStem:
		addRetired(figureImageKey)
		if !figurepolicy.VectorOnly(figureKind) {
			patch.figureKind = "none"
		}
		patch.diagramSpec = nil
		patch.figureSvg = nil
		patch.figureTikz = nil
		patch.figureCaption = nil
		patch.figureImageKey = nil
		patch.figureMode = "auto"
		return patch, nil

	case modeRecropOption, modeClearOption:
		var nextKeyPtr *string
		if req.Mode == modeRecropOption {
			k := req.NextKey
			nextKeyPtr = &k
		}
		if req.Mode == modeRecropOption && req.ClearStemFigure {
			addRetired(figureImageKey)
			patch.figureKind = "none"
			patch.diagramSpec = nil
			patch.figureSvg = nil
			patch.figureTikz = nil
			patch.figureCaption = nil
			patch.figureImageKey = nil
			patch.figureMode = "auto"
		}

		if req.PartID != "" {
			parts := parseParts(partsRaw)
			targetIdx := -1
			for i := range parts {
				if parts[i].ID == req.PartID {
					targetIdx = i
					break
				}
			}
			if targetIdx < 0 {
				return nil, assets.ErrNotFound("指定小问不存在")
			}
			if req.Mode == modeRecropOption && figurepolicy.VectorOnly(parts[targetIdx].FigureKind) {
				return nil, assets.ErrConflict("数理配图仅允许矢量重绘")
			}
			if req.Mode == modeRecropOption && parts[targetIdx].Kind != "choice" {
				return nil, assets.ErrBadRequest("仅选择题小问支持分选项独立配图")
			}
			updatedOpts, _, nextLayout, replaced := applyOptionFigureUpdate(
				parts[targetIdx].StructuredOptions,
				nil,
				nonEmptyString(parts[targetIdx].OptionLayout, "auto"),
				req.OptionKey,
				nextKeyPtr,
				true,
			)
			if replaced != "" {
				r := replaced
				addRetired(&r)
			}
			parts[targetIdx].StructuredOptions = updatedOpts
			parts[targetIdx].OptionLayout = nextLayout
			partsBytes, err := json.Marshal(parts)
			if err != nil {
				return nil, err
			}
			patch.parts = partsBytes
			return patch, nil
		}

		if req.Mode == modeRecropOption && kind != "choice" {
			return nil, assets.ErrBadRequest("仅选择题支持分选项独立配图")
		}
		structOpts := parseStructuredOptions(structuredOptionsRaw)
		optsJSON := parseStringSlice(optionsJSONRaw)
		updatedOpts, updatedJSON, nextLayout, replaced := applyOptionFigureUpdate(
			structOpts, optsJSON, patch.optionLayout, req.OptionKey, nextKeyPtr, true,
		)
		if replaced != "" {
			r := replaced
			addRetired(&r)
		}
		sb, err := json.Marshal(updatedOpts)
		if err != nil {
			return nil, err
		}
		jb, err := json.Marshal(updatedJSON)
		if err != nil {
			return nil, err
		}
		patch.structuredOptions = sb
		patch.optionsJSON = jb
		patch.optionLayout = nextLayout
		return patch, nil
	}

	return patch, nil
}

// applyOptionFigureUpdate ports apps/api/src/option-figures.ts applyOptionFigureUpdate 1:1.
func applyOptionFigureUpdate(
	structuredOptions []StructuredOption,
	optionsJSON []string,
	optionLayout string,
	optionKey string,
	nextFigureKey *string,
	clearSVG bool,
) ([]StructuredOption, []string, string, string) {
	normKey := NormalizeOptionKey(optionKey)
	base := make([]StructuredOption, 0, max(len(structuredOptions), 4))
	for _, o := range structuredOptions {
		k := NormalizeOptionKey(o.Key)
		if k == "" {
			k = strings.ToUpper(strings.TrimSpace(o.Key))
		}
		base = append(base, StructuredOption{
			Key:            k,
			ContentLatex:   strings.TrimSpace(o.ContentLatex),
			FigureSvg:      o.FigureSvg,
			FigureImageKey: o.FigureImageKey,
		})
	}

	if len(base) == 0 && len(optionsJSON) > 0 {
		base = parseOptionLinesFallback(optionsJSON)
	}
	if len(base) == 0 && nextFigureKey != nil && *nextFigureKey != "" {
		seedKeys := []string{"A", "B", "C", "D"}
		hasKey := false
		for _, k := range seedKeys {
			if k == normKey {
				hasKey = true
				break
			}
		}
		if !hasKey {
			seedKeys = append(seedKeys, normKey)
		}
		for _, k := range seedKeys {
			base = append(base, StructuredOption{Key: k})
		}
	}

	foundIdx := -1
	for i := range base {
		if NormalizeOptionKey(base[i].Key) == normKey {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		if nextFigureKey == nil || *nextFigureKey == "" {
			return base, optionsJSON, optionLayout, ""
		}
		base = append(base, StructuredOption{Key: normKey})
		foundIdx = len(base) - 1
	}

	prev := base[foundIdx]
	replacedKey := ""
	if prev.FigureImageKey != nil && strings.TrimSpace(*prev.FigureImageKey) != "" {
		if nextFigureKey == nil || *prev.FigureImageKey != *nextFigureKey {
			replacedKey = *prev.FigureImageKey
		}
	}

	base[foundIdx].Key = normKey
	base[foundIdx].FigureImageKey = nextFigureKey
	if clearSVG {
		base[foundIdx].FigureSvg = nil
	}

	nextLayout := optionLayout
	if nextFigureKey != nil && *nextFigureKey != "" && optionLayout == "in_stem_figure" {
		nextLayout = "grid-2"
	}

	nextJSON := make([]string, 0, len(base))
	for _, o := range base {
		if o.ContentLatex != "" {
			nextJSON = append(nextJSON, o.Key+". "+o.ContentLatex)
		} else {
			nextJSON = append(nextJSON, o.Key+".")
		}
	}

	return base, nextJSON, nextLayout, replacedKey
}

func parseOptionLinesFallback(lines []string) []StructuredOption {
	out := make([]StructuredOption, 0, len(lines))
	idx := 0
	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if m := optionLineRe.FindStringSubmatch(trimmed); len(m) == 3 {
			out = append(out, StructuredOption{
				Key:          NormalizeOptionKey(m[1]),
				ContentLatex: strings.TrimSpace(m[2]),
			})
		} else {
			key := string(rune('A' + min(25, idx)))
			out = append(out, StructuredOption{
				Key:          key,
				ContentLatex: trimmed,
			})
		}
		idx++
	}
	return out
}

func nonEmptyJSONArray(raw []byte) []byte {
	if len(raw) == 0 {
		return []byte("[]")
	}
	return raw
}

func nonEmptyString(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}
