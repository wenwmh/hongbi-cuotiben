package figures

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

var (
	trailingParenRe          = regexp.MustCompile(`[（(]([^（）()]{2,80})[）)]\s*[。.]?\s*$`)
	stageDirForbiddenCharsRe = regexp.MustCompile(`[0-9=$\\<>+\-×÷°%℃Ωπ≈≤≥≠]`)
	stageDirForbiddenWordsRe = regexp.MustCompile(`(?:其中|已知|若|且|当|取|满足|边长|阻值|电阻|温度|长度|面积|体积|质量|速度|半径|直径|角度|共线|平行|垂直|相切|相等|均为|分别为|溶解度|曲线|正方形|三角形|逆时针|顺时针|保留|单位)`)
	pureStageDirPatterns     = []*regexp.Regexp{
		regexp.MustCompile(`^(?:图中|如图|下图|上图)\s*(?:给出了?|所示|展示了?|画出了?|包含|为|是)\s*(?:(?:[A-H](?:\s*[,，、/与和]\s*[A-H]){1,7}\s*)?(?:(?:四|三|两|各)?(?:幅|个|张|组))?\s*(?:选项)?(?:圆形|几何|函数|电路|统计|平面|立体)?\s*(?:图形|图像|图案|示意图|电路图|三视图|选项图|图片|图|选项)|(?:各)?选项(?:图形|图像|图)?)\s*[。.]?$`),
		regexp.MustCompile(`^(?:选项见图|选项如图(?:所示)?|(?:各|四个|四幅|三个|三幅)?选项(?:图形|图像)?(?:均)?(?:在图中(?:给出)?|如图(?:所示)?|见图|为图(?:形|像)?))\s*[。.]?$`),
	}
	superscriptRunRe = regexp.MustCompile(`[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+`)
	subscriptRunRe   = regexp.MustCompile(`[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+`)
	minusCharsRe     = regexp.MustCompile(`[−﹣－]`)
	leCmdRe          = regexp.MustCompile(`≤|\\leqslant\b|\\leq\b`)
	geCmdRe          = regexp.MustCompile(`≥|\\geqslant\b|\\geq\b`)
	neCmdRe          = regexp.MustCompile(`≠|\\ne\b`)
	mathDelimRe      = regexp.MustCompile(`\\\(|\\\)|\\\[|\\\]|\$`)
	sizeCmdRe        = regexp.MustCompile(`\\(?:left|right|big|Big|bigg|Bigg)\b`)
	spaceCmdRe       = regexp.MustCompile(`\\(?:quad|qquad|enspace|thinspace|,|;|:|!)`)
	multiSpaceRe     = regexp.MustCompile(`\s+`)
	opSpaceRe        = regexp.MustCompile(`\s*([+\-=<>()\[\]{},.;:?!^_])\s*`)
	cjkRightSpaceRe  = regexp.MustCompile(`([\x{4e00}-\x{9fff}])\s+`)
	cjkLeftSpaceRe   = regexp.MustCompile(`\s+([\x{4e00}-\x{9fff}])`)
	doubleParenNoRe  = regexp.MustCompile(`\(\((\d+)\)\)`)
)

var superscriptMap = map[rune]string{
	'⁰': "0", '¹': "1", '²': "2", '³': "3", '⁴': "4",
	'⁵': "5", '⁶': "6", '⁷': "7", '⁸': "8", '⁹': "9",
	'⁺': "+", '⁻': "-", '⁼': "=", '⁽': "(", '⁾': ")", 'ⁿ': "n", 'ⁱ': "i",
}

var subscriptMap = map[rune]string{
	'₀': "0", '₁': "1", '₂': "2", '₃': "3", '₄': "4",
	'₅': "5", '₆': "6", '₇': "7", '₈': "8", '₉': "9",
	'₊': "+", '₋': "-", '₌': "=", '₍': "(", '₎': ")",
	'ₐ': "a", 'ₑ': "e", 'ₒ': "o", 'ₓ': "x", 'ₕ': "h",
	'ₖ': "k", 'ₗ': "l", 'ₘ': "m", 'ₙ': "n", 'ₚ': "p", 'ₛ': "s", 'ₜ': "t",
}

func sha256HexString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func stripStemStageDirection(stem string) string {
	out := strings.TrimSpace(stem)
	for {
		loc := trailingParenRe.FindStringSubmatchIndex(out)
		if len(loc) < 4 {
			break
		}
		inner := strings.TrimSpace(out[loc[2]:loc[3]])
		if inner == "" || stageDirForbiddenCharsRe.MatchString(inner) || stageDirForbiddenWordsRe.MatchString(inner) {
			break
		}
		matched := false
		for _, p := range pureStageDirPatterns {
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

func expandUnicodeScripts(raw string) string {
	s := superscriptRunRe.ReplaceAllStringFunc(raw, func(run string) string {
		var b strings.Builder
		b.WriteString("^{")
		for _, ch := range run {
			if rep, ok := superscriptMap[ch]; ok {
				b.WriteString(rep)
			} else {
				b.WriteRune(ch)
			}
		}
		b.WriteByte('}')
		return b.String()
	})
	return subscriptRunRe.ReplaceAllStringFunc(s, func(run string) string {
		var b strings.Builder
		b.WriteString("_{")
		for _, ch := range run {
			if rep, ok := subscriptMap[ch]; ok {
				b.WriteString(rep)
			} else {
				b.WriteRune(ch)
			}
		}
		b.WriteByte('}')
		return b.String()
	})
}

func normalizeQuestionNo(no string) string {
	var b strings.Builder
	for _, ch := range no {
		switch {
		case ch >= 0x2460 && ch <= 0x2473:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2460 + 1)))
			b.WriteByte(')')
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2474 + 1)))
			b.WriteByte(')')
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteByte('.')
			b.WriteString(strconv.Itoa(int(ch - 0x2488 + 1)))
		default:
			b.WriteRune(ch)
		}
	}
	s := norm.NFKC.String(b.String())
	s = multiSpaceRe.ReplaceAllString(s, "")
	return doubleParenNoRe.ReplaceAllString(s, "($1)")
}

func normalizeTextForFingerprint(raw string) string {
	s := norm.NFKC.String(expandUnicodeScripts(stripStemStageDirection(raw)))
	s = minusCharsRe.ReplaceAllString(s, "-")
	s = strings.ReplaceAll(s, "＋", "+")
	s = strings.ReplaceAll(s, "×", `\times `)
	s = strings.ReplaceAll(s, "÷", `\div `)
	s = leCmdRe.ReplaceAllString(s, `\le `)
	s = geCmdRe.ReplaceAllString(s, `\ge `)
	s = neCmdRe.ReplaceAllString(s, `\neq `)
	s = mathDelimRe.ReplaceAllString(s, " ")
	s = sizeCmdRe.ReplaceAllString(s, " ")
	s = spaceCmdRe.ReplaceAllString(s, " ")
	s = strings.ReplaceAll(s, "。", ".")
	s = strings.TrimSpace(multiSpaceRe.ReplaceAllString(s, " "))
	s = opSpaceRe.ReplaceAllString(s, "$1")
	s = cjkRightSpaceRe.ReplaceAllString(s, "$1")
	s = cjkLeftSpaceRe.ReplaceAllString(s, "$1")
	return strings.TrimSpace(multiSpaceRe.ReplaceAllString(s, " "))
}

func fingerprintOptionList(opts []StructuredOption) []string {
	out := make([]string, 0, len(opts))
	for _, opt := range opts {
		key := strings.ToUpper(strings.TrimSpace(opt.Key))
		content := normalizeTextForFingerprint(opt.ContentLatex)
		svgSig := ""
		if opt.FigureSvg != nil && strings.TrimSpace(*opt.FigureSvg) != "" {
			svgSig = "#svg:" + sha256HexString(strings.TrimSpace(*opt.FigureSvg))
		}
		imgSig := ""
		if opt.FigureImageKey != nil && strings.TrimSpace(*opt.FigureImageKey) != "" {
			imgSig = "#img"
		}
		out = append(out, key+":"+content+svgSig+imgSig)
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

// ComputeQuestionFingerprint computes the exact v2 SHA-256 content_fingerprint matching
// packages/schema/src/fingerprint.ts computeQuestionFingerprint.
func ComputeQuestionFingerprint(
	kind, stemLatex string,
	structuredOptions []StructuredOption,
	optionsJSON []string,
	parts []QuestionPart,
) string {
	normKind := strings.ToLower(strings.TrimSpace(kind))
	if normKind == "" {
		normKind = "written"
	}
	normStem := normalizeTextForFingerprint(stemLatex)

	opts := structuredOptions
	if len(opts) == 0 && len(optionsJSON) > 0 {
		opts = parseOptionLinesFallback(optionsJSON)
	}
	normOpts := fingerprintOptionList(opts)

	normParts := make([]fpPart, 0, len(parts))
	for _, p := range parts {
		pKind := strings.ToLower(strings.TrimSpace(p.Kind))
		if pKind == "" {
			pKind = "written"
		}
		svgSig := ""
		if p.FigureSvg != nil && strings.TrimSpace(*p.FigureSvg) != "" {
			svgSig = "#svg:" + sha256HexString(strings.TrimSpace(*p.FigureSvg))
		}
		imgSig := ""
		if p.FigureImageKey != nil && strings.TrimSpace(*p.FigureImageKey) != "" {
			imgSig = "#img"
		}
		normParts = append(normParts, fpPart{
			No:      normalizeQuestionNo(p.PartNo),
			Kind:    pKind,
			Stem:    normalizeTextForFingerprint(p.StemLatex),
			Options: fingerprintOptionList(p.StructuredOptions),
			Fig:     svgSig + imgSig,
		})
	}

	raw, _ := json.Marshal(fpPayload{
		V:       2,
		Kind:    normKind,
		Stem:    normStem,
		Options: normOpts,
		Parts:   normParts,
	})
	return "sha256:" + sha256HexString(string(raw))
}
