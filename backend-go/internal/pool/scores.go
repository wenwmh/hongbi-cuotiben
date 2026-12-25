package pool

import (
	"math"
	"strings"
)

func sumPartsMaxScore(parts []QuestionPart) float64 {
	var sum float64
	for _, p := range parts {
		sum += p.MaxScore
	}
	return math.Round(sum*100) / 100
}

func alignCompositeMaxScore(parts []QuestionPart, fallback float64) float64 {
	if len(parts) > 0 {
		return sumPartsMaxScore(parts)
	}
	return fallback
}

func scalePartScores(parts []QuestionPart, targetMaxScore float64) map[string]float64 {
	out := make(map[string]float64, len(parts))
	if len(parts) == 0 {
		return out
	}
	targetCents := int(math.Round(targetMaxScore * 100))
	var baseTotal float64
	for _, p := range parts {
		if p.MaxScore > 0 {
			baseTotal += p.MaxScore
		}
	}
	assignedCents := 0
	for i, p := range parts {
		if i == len(parts)-1 {
			rem := targetCents - assignedCents
			if rem < 0 {
				rem = 0
			}
			out[p.ID] = float64(rem) / 100
			continue
		}
		var share int
		if baseTotal > 0 {
			pm := math.Max(0, p.MaxScore)
			share = int(math.Round(float64(targetCents) * pm / baseTotal))
		} else {
			share = int(math.Round(float64(targetCents) / float64(len(parts))))
		}
		if share < 0 {
			share = 0
		}
		if maxLeft := targetCents - assignedCents; share > maxLeft {
			share = maxLeft
		}
		assignedCents += share
		out[p.ID] = float64(share) / 100
	}
	return out
}

func applyPartScoresOverride(parts []QuestionPart, override map[string]float64) []QuestionPart {
	out := make([]QuestionPart, len(parts))
	copy(out, parts)
	if len(override) == 0 || len(parts) == 0 {
		return out
	}
	for i := range out {
		if v, ok := override[out[i].ID]; ok {
			out[i].MaxScore = v
		}
	}
	return out
}

// ReconcileSlotAfterErrata mirrors apps/api/src/questions.ts reconcileSlotAfterErrata.
func ReconcileSlotAfterErrata(
	updatedParts []QuestionPart,
	updatedDefaultMaxScore float64,
	previousDefaultMaxScore float64,
	slotMaxScore float64,
	slotOverride map[string]float64,
) (maxScore float64, partOverride map[string]float64, changed bool) {
	if len(updatedParts) == 0 {
		return slotMaxScore, nil, slotOverride != nil
	}

	hadCustomScore := slotOverride != nil ||
		int(math.Round(slotMaxScore*100)) != int(math.Round(previousDefaultMaxScore*100))

	if !hadCustomScore {
		nextMax := sumPartsMaxScore(updatedParts)
		ch := int(math.Round(slotMaxScore*100)) != int(math.Round(nextMax*100)) || slotOverride != nil
		return nextMax, nil, ch
	}

	validIDs := make(map[string]struct{}, len(updatedParts))
	for _, p := range updatedParts {
		validIDs[p.ID] = struct{}{}
	}
	if slotOverride != nil {
		allValid := true
		for k := range slotOverride {
			if _, ok := validIDs[k]; !ok {
				allValid = false
				break
			}
		}
		if allValid {
			applied := applyPartScoresOverride(updatedParts, slotOverride)
			if int(math.Round(sumPartsMaxScore(applied)*100)) == int(math.Round(slotMaxScore*100)) {
				return slotMaxScore, slotOverride, false
			}
		}
	}
	if int(math.Round(slotMaxScore*100)) == int(math.Round(updatedDefaultMaxScore*100)) {
		return slotMaxScore, nil, true
	}
	return slotMaxScore, scalePartScores(updatedParts, slotMaxScore), true
}

func validateSubFigureImageKeys(
	existingOpts []StructuredOption, existingParts []QuestionPart,
	nextOpts []StructuredOption, nextParts []QuestionPart,
) error {
	allowed := make(map[string]struct{})
	for _, o := range existingOpts {
		if o.FigureImageKey != nil && *o.FigureImageKey != "" {
			allowed[*o.FigureImageKey] = struct{}{}
		}
	}
	for _, p := range existingParts {
		if p.FigureImageKey != nil && *p.FigureImageKey != "" {
			allowed[*p.FigureImageKey] = struct{}{}
		}
		for _, o := range p.StructuredOptions {
			if o.FigureImageKey != nil && *o.FigureImageKey != "" {
				allowed[*o.FigureImageKey] = struct{}{}
			}
		}
	}
	check := func(key *string) error {
		if key != nil && *key != "" {
			if _, ok := allowed[*key]; !ok {
				return errBad("不允许直接引用未授权的子题或选项配图路径")
			}
		}
		return nil
	}
	for _, o := range nextOpts {
		if err := check(o.FigureImageKey); err != nil {
			return err
		}
	}
	for _, p := range nextParts {
		if err := check(p.FigureImageKey); err != nil {
			return err
		}
		for _, o := range p.StructuredOptions {
			if err := check(o.FigureImageKey); err != nil {
				return err
			}
		}
	}
	return nil
}

type patchOptionsInput struct {
	NextKind               string
	HasPatchStructured     bool
	PatchStructuredOptions []StructuredOption
	HasPatchJSON           bool
	PatchOptionsJSON       []string
	HasPatchLayout         bool
	PatchOptionLayout      string
	LiveStructuredOptions  []StructuredOption
	LiveOptionsJSON        []string
	LiveOptionLayout       string
	HasFigure              bool
}

func resolvePatchOptionsInput(in patchOptionsInput) (
	structuredOpts []StructuredOption,
	optionsJSON []string,
	optionLayout string,
	err error,
) {
	if in.NextKind != "choice" {
		return []StructuredOption{}, []string{}, "auto", nil
	}
	if in.HasPatchStructured && in.HasPatchJSON {
		cleanJSON := make([]string, 0, len(in.PatchOptionsJSON))
		for _, s := range in.PatchOptionsJSON {
			if t := strings.TrimSpace(s); t != "" {
				cleanJSON = append(cleanJSON, t)
			}
		}
		if len(in.PatchStructuredOptions) > 0 && len(cleanJSON) > 0 {
			layout := "auto"
			if in.HasPatchLayout {
				layout = in.PatchOptionLayout
			}
			parsed := normalizeChoiceOptions(choiceNormInput{
				Kind: "choice", StemLatex: "x", OptionsJSON: cleanJSON,
				OptionLayout: layout, HasFigure: in.HasFigure,
			}).StructuredOptions
			if len(parsed) != len(in.PatchStructuredOptions) {
				return nil, nil, "", errBad("optionsJson 与 structuredOptions 内容不一致，请仅提交其中一个权威字段或保持两者一致")
			}
			for i, pj := range parsed {
				if strings.ToUpper(pj.Key) != strings.ToUpper(strings.TrimSpace(in.PatchStructuredOptions[i].Key)) ||
					strings.TrimSpace(pj.ContentLatex) != strings.TrimSpace(in.PatchStructuredOptions[i].ContentLatex) {
					return nil, nil, "", errBad("optionsJson 与 structuredOptions 内容不一致，请仅提交其中一个权威字段或保持两者一致")
				}
			}
		}
	}

	if in.HasPatchStructured {
		structuredOpts = in.PatchStructuredOptions
		optionsJSON = nil
	} else if in.HasPatchJSON {
		cleanJSON := make([]string, 0, len(in.PatchOptionsJSON))
		for _, s := range in.PatchOptionsJSON {
			if t := strings.TrimSpace(s); t != "" {
				cleanJSON = append(cleanJSON, t)
			}
		}
		liveHasFig := false
		for _, o := range in.LiveStructuredOptions {
			if (o.FigureSvg != nil && *o.FigureSvg != "") || (o.FigureImageKey != nil && *o.FigureImageKey != "") {
				liveHasFig = true
				break
			}
		}
		if liveHasFig && len(cleanJSON) > 0 {
			parsed := normalizeChoiceOptions(choiceNormInput{
				Kind: "choice", StemLatex: "x", OptionsJSON: cleanJSON, OptionLayout: "auto",
			}).StructuredOptions
			liveByKey := make(map[string]StructuredOption, len(in.LiveStructuredOptions))
			for _, o := range in.LiveStructuredOptions {
				liveByKey[strings.ToUpper(strings.TrimSpace(o.Key))] = o
			}
			structuredOpts = make([]StructuredOption, len(parsed))
			for i, o := range parsed {
				prev := liveByKey[strings.ToUpper(strings.TrimSpace(o.Key))]
				o.FigureSvg = prev.FigureSvg
				o.FigureImageKey = prev.FigureImageKey
				structuredOpts[i] = o
			}
			optionsJSON = nil
		} else {
			structuredOpts = nil
			optionsJSON = cleanJSON
		}
	} else {
		structuredOpts = in.LiveStructuredOptions
		optionsJSON = in.LiveOptionsJSON
	}

	probe := normalizeChoiceOptions(choiceNormInput{
		Kind: "choice", StemLatex: "x",
		StructuredOptions: structuredOpts, OptionsJSON: optionsJSON, OptionLayout: "auto",
	})
	hasSubstantive := false
	for _, o := range probe.StructuredOptions {
		if strings.TrimSpace(o.ContentLatex) != "" ||
			(o.FigureSvg != nil && *o.FigureSvg != "") ||
			(o.FigureImageKey != nil && *o.FigureImageKey != "") {
			hasSubstantive = true
			break
		}
	}
	if in.HasPatchLayout && in.PatchOptionLayout == "in_stem_figure" && hasSubstantive {
		return nil, nil, "", errBad("题图内嵌选项模式（in_stem_figure）不支持同时提交文字或独立配图选项")
	}

	if in.HasPatchLayout {
		optionLayout = in.PatchOptionLayout
	} else if in.LiveOptionLayout == "in_stem_figure" && hasSubstantive {
		optionLayout = "auto"
	} else {
		optionLayout = in.LiveOptionLayout
	}
	return structuredOpts, optionsJSON, optionLayout, nil
}
