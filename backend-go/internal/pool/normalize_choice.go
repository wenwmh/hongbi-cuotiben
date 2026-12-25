package pool

import (
	"regexp"
	"strings"
)

var (
	reUpperSingle     = regexp.MustCompile(`^[A-Z]$`)
	reOptParen        = regexp.MustCompile(`(?s)^\s*[（(]\s*([A-Z])\s*[）)]\s*(.*)$`)
	reOptPunct        = regexp.MustCompile(`(?s)^\s*([A-Z])(\s*)([.．、:：)）])(\s*)(.*)$`)
	reOptSpace        = regexp.MustCompile(`(?s)^\s*([A-Z])\s+(.+)$`)
	reMathOpStart     = regexp.MustCompile(`^[+\-=*/×÷^_]`)
	reMathCmpStart    = regexp.MustCompile(`^[+\-=*/×÷<>≤≥≠^_]`)
	reLetterList      = regexp.MustCompile(`^[A-Z](?:\s*[,，、]\s*[A-Z])*$`)
	reRatioTail       = regexp.MustCompile(`^[A-Za-z0-9\\($].*[:：=]`)
	reShellOptionText = regexp.MustCompile(`(?i)^(?:|见图|见上图|见下图|如图|如图所示|图中(?:选项)?[A-F]?|选项\s*[A-F]?|图\s*[A-F]?|[（(]?\s*见图\s*[)）]?)$`)
	reValidSVGTag     = regexp.MustCompile(`(?is)^<svg(?:\s[^>]*)?>[\s\S]*</svg>$`)
	reDangerousSVG    = regexp.MustCompile(`(?i)<script\b|javascript\s*:|on[a-z]+\s*=`)
)

func hasValidInlineSVG(raw *string) bool {
	if raw == nil {
		return false
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" || len(trimmed) > 100_000 {
		return false
	}
	if !reValidSVGTag.MatchString(trimmed) {
		return false
	}
	return !reDangerousSVG.MatchString(trimmed)
}

func isSequentialUppercaseBareGroup(rawList []string) bool {
	if len(rawList) < 2 {
		return false
	}
	for idx, raw := range rawList {
		expected := string(rune('A' + (idx % 26)))
		trimmed := strings.TrimSpace(raw)
		if !reUpperSingle.MatchString(trimmed) || trimmed != expected {
			return false
		}
	}
	return true
}

func parseSingleRawOption(raw string, index int) StructuredOption {
	trimmed := strings.TrimSpace(raw)
	fallbackKey := string(rune('A' + (index % 26)))

	if m := reOptParen.FindStringSubmatch(trimmed); len(m) == 3 {
		letter := m[1]
		rest := strings.TrimSpace(m[2])
		if letter == fallbackKey && !reMathOpStart.MatchString(rest) {
			return StructuredOption{Key: letter, ContentLatex: rest}
		}
	}

	if m := reOptPunct.FindStringSubmatch(trimmed); len(m) == 6 {
		letter, sep, afterSepSpace, rest := m[1], m[3], m[4], strings.TrimSpace(m[5])
		if letter == fallbackKey {
			reject := false
			if sep == "、" && reLetterList.MatchString(rest) {
				reject = true
			}
			if (sep == ":" || sep == "：") && afterSepSpace == "" && (reRatioTail.MatchString(rest) || reUpperSingle.MatchString(rest)) {
				reject = true
			}
			if (sep == ")" || sep == "）") && reMathOpStart.MatchString(rest) {
				reject = true
			}
			if !reject {
				return StructuredOption{Key: letter, ContentLatex: rest}
			}
		}
	}

	if m := reOptSpace.FindStringSubmatch(trimmed); len(m) == 3 {
		letter, rest := m[1], strings.TrimSpace(m[2])
		if letter == fallbackKey && !reMathCmpStart.MatchString(rest) {
			return StructuredOption{Key: letter, ContentLatex: rest}
		}
	}

	return StructuredOption{Key: fallbackKey, ContentLatex: trimmed}
}

func parseRawOptionsList(rawList []string, allowBareShell bool) []StructuredOption {
	if allowBareShell && isSequentialUppercaseBareGroup(rawList) {
		out := make([]StructuredOption, 0, len(rawList))
		for _, raw := range rawList {
			out = append(out, StructuredOption{Key: strings.TrimSpace(raw)})
		}
		return out
	}
	out := make([]StructuredOption, 0, len(rawList))
	for idx, raw := range rawList {
		out = append(out, parseSingleRawOption(raw, idx))
	}
	return out
}

type choiceNormInput struct {
	Kind              string
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions []StructuredOption
	OptionLayout      string
	HasFigure         bool
}

type choiceNormResult struct {
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions []StructuredOption
	OptionLayout      string
}

// normalizeChoiceOptions mirrors packages/schema/src/fingerprint.ts normalizeChoiceOptions.
func normalizeChoiceOptions(in choiceNormInput) choiceNormResult {
	hasOptionFigure := false
	for _, opt := range in.StructuredOptions {
		if hasValidInlineSVG(opt.FigureSvg) || (opt.FigureImageKey != nil && strings.TrimSpace(*opt.FigureImageKey) != "") {
			hasOptionFigure = true
			break
		}
	}
	shouldStripStage := in.Kind == "choice" && (in.HasFigure || hasOptionFigure)
	stemLatex := strings.TrimSpace(in.StemLatex)
	if shouldStripStage {
		if stripped := stripStemStageDirection(in.StemLatex); stripped != "" {
			stemLatex = stripped
		}
	}

	if in.Kind != "choice" {
		return choiceNormResult{
			StemLatex:         stemLatex,
			OptionsJSON:       []string{},
			StructuredOptions: []StructuredOption{},
			OptionLayout:      "auto",
		}
	}

	rawOptionsJSON := make([]string, 0, len(in.OptionsJSON))
	for _, s := range in.OptionsJSON {
		if t := strings.TrimSpace(s); t != "" {
			rawOptionsJSON = append(rawOptionsJSON, t)
		}
	}

	rawStructured := make([]StructuredOption, 0, len(in.StructuredOptions))
	for idx, opt := range in.StructuredOptions {
		key := strings.ToUpper(strings.TrimSpace(opt.Key))
		if key == "" {
			key = string(rune('A' + (idx % 26)))
		}
		var figSVG *string
		if hasValidInlineSVG(opt.FigureSvg) {
			t := strings.TrimSpace(*opt.FigureSvg)
			figSVG = &t
		}
		var figKey *string
		if opt.FigureImageKey != nil && strings.TrimSpace(*opt.FigureImageKey) != "" {
			t := *opt.FigureImageKey
			figKey = &t
		}
		rawStructured = append(rawStructured, StructuredOption{
			Key:            key,
			ContentLatex:   strings.TrimSpace(opt.ContentLatex),
			FigureSvg:      figSVG,
			FigureImageKey: figKey,
		})
	}

	allowBareShell := in.HasFigure || hasOptionFigure || in.OptionLayout == "in_stem_figure"
	parsedFromJSON := parseRawOptionsList(rawOptionsJSON, allowBareShell)
	baseStructured := parsedFromJSON
	if len(rawStructured) > 0 {
		baseStructured = rawStructured
	}

	hasRealContent := hasOptionFigure
	if !hasRealContent {
		for _, o := range baseStructured {
			c := strings.TrimSpace(o.ContentLatex)
			if (c != "" && !((in.HasFigure || in.OptionLayout == "in_stem_figure") && reShellOptionText.MatchString(c))) ||
				hasValidInlineSVG(o.FigureSvg) ||
				(o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) != "") {
				hasRealContent = true
				break
			}
		}
	}
	isShellOnly := len(baseStructured) > 0 && !hasRealContent
	isInStemFigure := !hasOptionFigure && ((in.OptionLayout == "in_stem_figure" && !hasRealContent) || (isShellOnly && in.HasFigure))

	if isInStemFigure {
		shell := make([]StructuredOption, 0, len(baseStructured))
		for _, o := range baseStructured {
			shell = append(shell, StructuredOption{Key: strings.ToUpper(o.Key)})
		}
		return choiceNormResult{
			StemLatex:         stemLatex,
			OptionsJSON:       []string{},
			StructuredOptions: shell,
			OptionLayout:      "in_stem_figure",
		}
	}

	syncedJSON := make([]string, 0, len(baseStructured))
	for _, o := range baseStructured {
		if o.ContentLatex != "" {
			syncedJSON = append(syncedJSON, o.Key+". "+o.ContentLatex)
		} else {
			syncedJSON = append(syncedJSON, o.Key+".")
		}
	}

	defaultOptFigLayout := "grid-2"
	if len(baseStructured) > 0 && len(baseStructured) <= 4 {
		allShort := true
		for _, o := range baseStructured {
			if len([]rune(o.ContentLatex)) > 12 {
				allShort = false
				break
			}
		}
		if allShort {
			defaultOptFigLayout = "inline-4"
		}
	}

	resolvedLayout := "auto"
	if in.OptionLayout != "" && in.OptionLayout != "in_stem_figure" {
		resolvedLayout = in.OptionLayout
	} else if hasOptionFigure {
		resolvedLayout = defaultOptFigLayout
	} else if in.OptionLayout == "in_stem_figure" {
		resolvedLayout = "list"
	}

	return choiceNormResult{
		StemLatex:         stemLatex,
		OptionsJSON:       syncedJSON,
		StructuredOptions: baseStructured,
		OptionLayout:      resolvedLayout,
	}
}
