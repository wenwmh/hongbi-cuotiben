package papers

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"golang.org/x/text/unicode/norm"
)

var (
	reTrailingParen  = regexp.MustCompile(`[（(]([^（）()]{2,80})[）)]\s*[。.]?\s*$`)
	reStageForbidChr = regexp.MustCompile(`[0-9=$\\<>+\-×÷°%℃Ωπ≈≤≥≠]`)
	reStageForbidWrd = regexp.MustCompile(`(?:其中|已知|若|且|当|取|满足|边长|阻值|电阻|温度|长度|面积|体积|质量|速度|半径|直径|角度|共线|平行|垂直|相切|相等|均为|分别为|溶解度|曲线|正方形|三角形|逆时针|顺时针|保留|单位)`)
	rePureStageDirs  = []*regexp.Regexp{
		regexp.MustCompile(`^(?:图中|如图|下图|上图)\s*(?:给出了?|所示|展示了?|画出了?|包含|为|是)\s*(?:(?:[A-H](?:\s*[,，、/与和]\s*[A-H]){1,7}\s*)?(?:(?:四|三|两|各)?(?:幅|个|张|组))?\s*(?:选项)?(?:圆形|几何|函数|电路|统计|平面|立体)?\s*(?:图形|图像|图案|示意图|电路图|三视图|选项图|图片|图|选项)|(?:各)?选项(?:图形|图像|图)?)\s*[。.]?$`),
		regexp.MustCompile(`^(?:选项见图|选项如图(?:所示)?|(?:各|四个|四幅|三个|三幅)?选项(?:图形|图像)?(?:均)?(?:在图中(?:给出)?|如图(?:所示)?|见图|为图(?:形|像)?))\s*[。.]?$`),
	}
	reSuperRun     = regexp.MustCompile(`[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+`)
	reSubRun       = regexp.MustCompile(`[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+`)
	reMinusChars   = regexp.MustCompile(`[−﹣－]`)
	reLeCmd        = regexp.MustCompile(`≤|\\leqslant\b|\\leq\b`)
	reGeCmd        = regexp.MustCompile(`≥|\\geqslant\b|\\geq\b`)
	reNeCmd        = regexp.MustCompile(`≠|\\ne\b`)
	reMathDelim    = regexp.MustCompile(`\\\(|\\\)|\\\[|\\\]|\$`)
	reSizeCmd      = regexp.MustCompile(`\\(?:left|right|big|Big|bigg|Bigg)\b`)
	reSpaceCmd     = regexp.MustCompile(`\\(?:quad|qquad|enspace|thinspace|,|;|:|!)`)
	reOpSpace      = regexp.MustCompile(`\s*([+\-=<>()\[\]{},.;:?!^_])\s*`)
	reCJKRight     = regexp.MustCompile(`([\x{4e00}-\x{9fff}])\s+`)
	reCJKLeft      = regexp.MustCompile(`\s+([\x{4e00}-\x{9fff}])`)
	reShellOpt     = regexp.MustCompile(`^(?i:|见图|见上图|见下图|如图|如图所示|图中(?:选项)?[A-F]?|选项\s*[A-F]?|图\s*[A-F]?|[（(]?\s*见图\s*[)）]?)$`)
	reParenOpt     = regexp.MustCompile(`^\s*[（(]\s*([A-Z])\s*[）)]\s*(?s:(.*))$`)
	rePunctOpt     = regexp.MustCompile(`^\s*([A-Z])(\s*)([.．、:：)）])(\s*)(?s:(.*))$`)
	reSpaceOpt     = regexp.MustCompile(`^\s*([A-Z])\s+(?s:(.+))$`)
	reBadOptRest   = regexp.MustCompile(`^[+\-=*/×÷^_]`)
	reBadSpaceRest = regexp.MustCompile(`^[+\-=*/×÷<>≤≥≠^_]`)
	reLetterList   = regexp.MustCompile(`^[A-Z](?:\s*[,，、]\s*[A-Z])*$`)
)

var superMap = map[rune]string{
	'⁰': "0", '¹': "1", '²': "2", '³': "3", '⁴': "4",
	'⁵': "5", '⁶': "6", '⁷': "7", '⁸': "8", '⁹': "9",
	'⁺': "+", '⁻': "-", '⁼': "=", '⁽': "(", '⁾': ")", 'ⁿ': "n", 'ⁱ': "i",
}

var subMap = map[rune]string{
	'₀': "0", '₁': "1", '₂': "2", '₃': "3", '₄': "4",
	'₅': "5", '₆': "6", '₇': "7", '₈': "8", '₉': "9",
	'₊': "+", '₋': "-", '₌': "=", '₍': "(", '₎': ")",
	'ₐ': "a", 'ₑ': "e", 'ₒ': "o", 'ₓ': "x", 'ₕ': "h",
	'ₖ': "k", 'ₗ': "l", 'ₘ': "m", 'ₙ': "n", 'ₚ': "p", 'ₛ': "s", 'ₜ': "t",
}

func stripStageDirection(stem string) string {
	out := strings.TrimSpace(stem)
	for {
		loc := reTrailingParen.FindStringSubmatchIndex(out)
		if len(loc) < 4 {
			break
		}
		inner := strings.TrimSpace(out[loc[2]:loc[3]])
		if inner == "" || reStageForbidChr.MatchString(inner) || reStageForbidWrd.MatchString(inner) {
			break
		}
		matched := false
		for _, p := range rePureStageDirs {
			if p.MatchString(inner) {
				matched = true
				break
			}
		}
		if !matched {
			break
		}
		next := strings.TrimSpace(out[:loc[0]])
		if next == "" || next == out {
			break
		}
		out = next
	}
	return out
}

func normalizeTextForFingerprint(raw string) string {
	s := reSuperRun.ReplaceAllStringFunc(stripStageDirection(raw), func(run string) string {
		var b strings.Builder
		b.WriteString("^{")
		for _, ch := range run {
			if r, ok := superMap[ch]; ok {
				b.WriteString(r)
			} else {
				b.WriteRune(ch)
			}
		}
		b.WriteByte('}')
		return b.String()
	})
	s = reSubRun.ReplaceAllStringFunc(s, func(run string) string {
		var b strings.Builder
		b.WriteString("_{")
		for _, ch := range run {
			if r, ok := subMap[ch]; ok {
				b.WriteString(r)
			} else {
				b.WriteRune(ch)
			}
		}
		b.WriteByte('}')
		return b.String()
	})
	s = norm.NFKC.String(s)
	s = reMinusChars.ReplaceAllString(s, "-")
	s = strings.ReplaceAll(s, "＋", "+")
	s = strings.ReplaceAll(s, "×", `\times `)
	s = strings.ReplaceAll(s, "÷", `\div `)
	s = reLeCmd.ReplaceAllString(s, `\le `)
	s = reGeCmd.ReplaceAllString(s, `\ge `)
	s = reNeCmd.ReplaceAllString(s, `\neq `)
	s = reMathDelim.ReplaceAllString(s, " ")
	s = reSizeCmd.ReplaceAllString(s, " ")
	s = reSpaceCmd.ReplaceAllString(s, " ")
	s = strings.ReplaceAll(s, "。", ".")
	s = strings.TrimSpace(reNormSpaces.ReplaceAllString(s, " "))
	s = reOpSpace.ReplaceAllString(s, "$1")
	s = reCJKRight.ReplaceAllString(s, "$1")
	s = reCJKLeft.ReplaceAllString(s, "$1")
	return strings.TrimSpace(reNormSpaces.ReplaceAllString(s, " "))
}

func parseSingleRawOption(raw string, index int) StructuredOption {
	trimmed := strings.TrimSpace(raw)
	fallbackKey := string(rune('A' + (index % 26)))
	if m := reParenOpt.FindStringSubmatch(trimmed); m != nil {
		rest := strings.TrimSpace(m[2])
		if m[1] == fallbackKey && !reBadOptRest.MatchString(rest) {
			return StructuredOption{Key: m[1], ContentLatex: rest}
		}
	}
	if m := rePunctOpt.FindStringSubmatch(trimmed); m != nil {
		letter, sep, afterSp, rest := m[1], m[3], m[4], strings.TrimSpace(m[5])
		if letter == fallbackKey {
			reject := false
			if sep == "、" && reLetterList.MatchString(rest) {
				reject = true
			}
			if (sep == ":" || sep == "：") && afterSp == "" && (strings.ContainsAny(rest, ":：=") || (len(rest) == 1 && rest[0] >= 'A' && rest[0] <= 'Z')) {
				reject = true
			}
			if (sep == ")" || sep == "）") && reBadOptRest.MatchString(rest) {
				reject = true
			}
			if !reject {
				return StructuredOption{Key: letter, ContentLatex: rest}
			}
		}
	}
	if m := reSpaceOpt.FindStringSubmatch(trimmed); m != nil {
		rest := strings.TrimSpace(m[2])
		if m[1] == fallbackKey && !reBadSpaceRest.MatchString(rest) {
			return StructuredOption{Key: m[1], ContentLatex: rest}
		}
	}
	return StructuredOption{Key: fallbackKey, ContentLatex: trimmed}
}

func parseRawOptionsList(rawList []string, allowBareShell bool) []StructuredOption {
	if allowBareShell && len(rawList) >= 2 {
		allBare := true
		for i, raw := range rawList {
			exp := string(rune('A' + (i % 26)))
			if strings.TrimSpace(raw) != exp {
				allBare = false
				break
			}
		}
		if allBare {
			out := make([]StructuredOption, len(rawList))
			for i, raw := range rawList {
				out[i] = StructuredOption{Key: strings.TrimSpace(raw)}
			}
			return out
		}
	}
	out := make([]StructuredOption, len(rawList))
	for i, raw := range rawList {
		out[i] = parseSingleRawOption(raw, i)
	}
	return out
}

// NormalizeChoiceOptions matches packages/schema/src/fingerprint.ts normalizeChoiceOptions.
func NormalizeChoiceOptions(kind, stemLatex string, optionsJSON []string, structured []StructuredOption, layout string, hasFigure bool) (string, []string, []StructuredOption, string) {
	hasOptFig := false
	for _, o := range structured {
		if SanitizeSVG(o.FigureSvg) != nil || derefStr(o.FigureImageKey) != "" {
			hasOptFig = true
			break
		}
	}
	stem := strings.TrimSpace(stemLatex)
	if kind == "choice" && (hasFigure || hasOptFig) {
		if stripped := stripStageDirection(stemLatex); stripped != "" {
			stem = stripped
		}
	}
	if kind != "choice" {
		return stem, []string{}, []StructuredOption{}, "auto"
	}
	cleanJSON := make([]string, 0, len(optionsJSON))
	for _, s := range optionsJSON {
		if t := strings.TrimSpace(s); t != "" {
			cleanJSON = append(cleanJSON, t)
		}
	}
	rawStruct := make([]StructuredOption, 0, len(structured))
	for i, o := range structured {
		k := strings.ToUpper(strings.TrimSpace(o.Key))
		if k == "" {
			k = string(rune('A' + (i % 26)))
		}
		rawStruct = append(rawStruct, StructuredOption{
			Key:            k,
			ContentLatex:   strings.TrimSpace(o.ContentLatex),
			FigureSvg:      SanitizeSVG(o.FigureSvg),
			FigureImageKey: strPtr(strings.TrimSpace(derefStr(o.FigureImageKey))),
		})
	}
	allowBare := hasFigure || hasOptFig || layout == "in_stem_figure"
	base := rawStruct
	if len(base) == 0 {
		base = parseRawOptionsList(cleanJSON, allowBare)
	}
	hasReal := hasOptFig
	if !hasReal {
		for _, o := range base {
			if (o.ContentLatex != "" && !((hasFigure || layout == "in_stem_figure") && reShellOpt.MatchString(o.ContentLatex))) ||
				o.FigureSvg != nil || o.FigureImageKey != nil {
				hasReal = true
				break
			}
		}
	}
	isShell := len(base) > 0 && !hasReal
	if !hasOptFig && ((layout == "in_stem_figure" && !hasReal) || (isShell && hasFigure)) {
		shell := make([]StructuredOption, len(base))
		for i, o := range base {
			shell[i] = StructuredOption{Key: strings.ToUpper(o.Key)}
		}
		return stem, []string{}, shell, "in_stem_figure"
	}
	synced := make([]string, len(base))
	for i, o := range base {
		if o.ContentLatex != "" {
			synced[i] = fmt.Sprintf("%s. %s", o.Key, o.ContentLatex)
		} else {
			synced[i] = o.Key + "."
		}
	}
	resolved := layout
	if resolved == "" || resolved == "in_stem_figure" {
		if hasOptFig {
			shortAll := len(base) > 0 && len(base) <= 4
			for _, o := range base {
				if len([]rune(o.ContentLatex)) > 12 {
					shortAll = false
					break
				}
			}
			if shortAll {
				resolved = "inline-4"
			} else {
				resolved = "grid-2"
			}
		} else if layout == "in_stem_figure" {
			resolved = "list"
		} else {
			resolved = "auto"
		}
	}
	return stem, synced, base, resolved
}

// ComputeQuestionFingerprint matches packages/schema/src/fingerprint.ts v2 SHA-256 fingerprint.
func ComputeQuestionFingerprint(kind, stemLatex string, structured []StructuredOption, optionsJSON []string, parts []QuestionPart) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" {
		k = "written"
	}
	opts := structured
	if len(opts) == 0 && len(optionsJSON) > 0 {
		clean := make([]string, 0, len(optionsJSON))
		for _, s := range optionsJSON {
			if t := strings.TrimSpace(s); t != "" {
				clean = append(clean, t)
			}
		}
		opts = parseRawOptionsList(clean, false)
	}
	fpOpts := func(list []StructuredOption) []string {
		out := make([]string, 0, len(list))
		for _, o := range list {
			sig := strings.ToUpper(strings.TrimSpace(o.Key)) + ":" + normalizeTextForFingerprint(o.ContentLatex)
			if o.FigureSvg != nil && strings.TrimSpace(*o.FigureSvg) != "" {
				sig += "#svg:" + sha256Hex(strings.TrimSpace(*o.FigureSvg))
			}
			if o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) != "" {
				sig += "#img"
			}
			out = append(out, sig)
		}
		return out
	}
	type fpPart struct {
		No      string   `json:"no"`
		Kind    string   `json:"kind"`
		Stem    string   `json:"stem"`
		Options []string `json:"options"`
		Fig     string   `json:"fig"`
	}
	type fpPayload struct {
		V       int      `json:"v"`
		Kind    string   `json:"kind"`
		Stem    string   `json:"stem"`
		Options []string `json:"options"`
		Parts   []fpPart `json:"parts"`
	}
	fpParts := make([]fpPart, 0, len(parts))
	for _, p := range parts {
		pk := strings.ToLower(strings.TrimSpace(p.Kind))
		if pk == "" {
			pk = "written"
		}
		fig := ""
		if p.FigureSvg != nil && strings.TrimSpace(*p.FigureSvg) != "" {
			fig += "#svg:" + sha256Hex(strings.TrimSpace(*p.FigureSvg))
		}
		if p.FigureImageKey != nil && strings.TrimSpace(*p.FigureImageKey) != "" {
			fig += "#img"
		}
		fpParts = append(fpParts, fpPart{
			No:      NormalizeQuestionNo(p.PartNo),
			Kind:    pk,
			Stem:    normalizeTextForFingerprint(p.StemLatex),
			Options: fpOpts(p.StructuredOptions),
			Fig:     fig,
		})
	}
	raw, _ := json.Marshal(fpPayload{
		V: 2, Kind: k, Stem: normalizeTextForFingerprint(stemLatex), Options: fpOpts(opts), Parts: fpParts,
	})
	return "sha256:" + sha256Hex(string(raw))
}
