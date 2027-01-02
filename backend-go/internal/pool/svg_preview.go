package pool

import (
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"io"
	"regexp"
	"strings"
)

var (
	reUnsafeAttrVal  = regexp.MustCompile(`(?i)[\\<>]|javascript\s*:|data\s*:|https?\s*:|//`)
	reURLAttr        = regexp.MustCompile(`(?i)url\s*\(`)
	reSafeURLAttr    = regexp.MustCompile(`^url\(#[\w.-]+\)$`)
	rePreviewCmd     = regexp.MustCompile(`\\[a-zA-Z]+`)
	rePreviewSymGap  = regexp.MustCompile(`([⊙△∠])\s+([A-Z])`)
	rePreviewFracBB  = regexp.MustCompile(`\\(?:d|t|c)?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}`)
	rePreviewFracBC  = regexp.MustCompile(`\\(?:d|t|c)?frac\s*\{([^{}]+)\}\s*([0-9a-zA-Z])`)
	rePreviewFracCB  = regexp.MustCompile(`\\(?:d|t|c)?frac\s*([0-9a-zA-Z])\s*\{([^{}]+)\}`)
	rePreviewFracCC  = regexp.MustCompile(`\\(?:d|t|c)?frac\s*([0-9a-zA-Z])\s*([0-9a-zA-Z])`)
	rePreviewSqrtB   = regexp.MustCompile(`\\sqrt\s*\{([^{}]+)\}`)
	rePreviewSqrtC   = regexp.MustCompile(`\\sqrt\s*([0-9a-zA-Z])`)
	rePreviewTextCmd = regexp.MustCompile(`\\(?:text|textrm|textbf|textit|mathrm|mathbf|mathit)\s*\{([^{}]*)\}`)
	rePreviewDeg     = regexp.MustCompile(`\^\s*\{\s*\\circ\s*\}|\^\s*\\circ\b`)
	rePreviewLeftDot = regexp.MustCompile(`\\(?:left|right)\s*\.`)
	rePreviewFuncCmd = regexp.MustCompile(`\\(?:sin|cos|tan|cot|log|ln|lg|lim)`)
)

var previewSymbolReplacers = []struct {
	re  *regexp.Regexp
	rep string
}{
	{regexp.MustCompile(`\\odot\b`), "⊙"},
	{regexp.MustCompile(`\\bigtriangleup\b`), "△"},
	{regexp.MustCompile(`\\triangle\b`), "△"},
	{regexp.MustCompile(`\\measuredangle\b`), "∠"},
	{regexp.MustCompile(`\\angle\b`), "∠"},
	{regexp.MustCompile(`\\perp\b`), "⊥"},
	{regexp.MustCompile(`\\parallel\b`), "∥"},
	{regexp.MustCompile(`\\cong\b`), "≌"},
	{regexp.MustCompile(`\\sim\b`), "∽"},
	{regexp.MustCompile(`\\degree\b`), "°"},
	{regexp.MustCompile(`\\cdot\b`), "·"},
	{regexp.MustCompile(`\\times\b`), "×"},
	{regexp.MustCompile(`\\div\b`), "÷"},
	{regexp.MustCompile(`\\pm\b`), "±"},
	{regexp.MustCompile(`\\(?:leqslant|leq|le)\b`), "≤"},
	{regexp.MustCompile(`\\(?:geqslant|geq|ge)\b`), "≥"},
	{regexp.MustCompile(`\\(?:neq|ne)\b`), "≠"},
	{regexp.MustCompile(`\\approx\b`), "≈"},
	{regexp.MustCompile(`\\pi\b`), "π"},
	{regexp.MustCompile(`\\alpha\b`), "α"},
	{regexp.MustCompile(`\\beta\b`), "β"},
	{regexp.MustCompile(`\\theta\b`), "θ"},
}

var svgAllowedTags = func() map[string]bool {
	m := make(map[string]bool)
	for _, t := range strings.Fields("svg g defs path circle ellipse line polyline polygon rect text tspan title desc marker clipPath linearGradient radialGradient stop") {
		m[t] = true
	}
	return m
}()

var svgAllowedAttrs = func() map[string]bool {
	m := make(map[string]bool)
	for _, a := range strings.Fields("id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry dx dy points d fill stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin fill-rule transform opacity fill-opacity stroke-opacity text-anchor dominant-baseline font-size font-weight font-family offset stop-color stop-opacity marker-width marker-height markerWidth markerHeight refX refY orient marker-end marker-start clip-path") {
		m[a] = true
	}
	return m
}()

func escapeXMLText(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

// SanitizeSVG parses XML and emits only passive geometry/text in the SVG namespace,
// matching packages/grading-core/src/latex.ts sanitizeSvg.
func SanitizeSVG(input *string) *string {
	if input == nil || *input == "" || len(*input) > 100000 {
		return nil
	}
	dec := xml.NewDecoder(strings.NewReader(*input))
	dec.Strict = true
	var out strings.Builder
	var stack []bool
	for {
		tok, err := dec.RawToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		switch t := tok.(type) {
		case xml.Directive:
			if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(string(t))), "DOCTYPE") {
				return nil
			}
		case xml.StartElement:
			name := t.Name.Local
			if t.Name.Space != "" {
				name = t.Name.Space + ":" + name
			}
			isRoot := len(stack) == 0
			if isRoot && name != "svg" {
				return nil
			}
			allowed := svgAllowedTags[name] && (isRoot || stack[len(stack)-1])
			stack = append(stack, allowed)
			if !allowed {
				continue
			}
			out.WriteByte('<')
			out.WriteString(name)
			if isRoot {
				out.WriteString(` xmlns="http://www.w3.org/2000/svg"`)
			}
			for _, attr := range t.Attr {
				key := attr.Name.Local
				if attr.Name.Space != "" {
					key = attr.Name.Space + ":" + key
				}
				if !svgAllowedAttrs[key] || reUnsafeAttrVal.MatchString(attr.Value) {
					continue
				}
				if reURLAttr.MatchString(attr.Value) && !reSafeURLAttr.MatchString(attr.Value) {
					continue
				}
				out.WriteByte(' ')
				out.WriteString(key)
				out.WriteString(`="`)
				out.WriteString(escapeXMLText(attr.Value))
				out.WriteByte('"')
			}
			out.WriteByte('>')
		case xml.EndElement:
			if len(stack) == 0 {
				return nil
			}
			allowed := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if allowed {
				name := t.Name.Local
				if t.Name.Space != "" {
					name = t.Name.Space + ":" + name
				}
				out.WriteString("</")
				out.WriteString(name)
				out.WriteByte('>')
			}
		case xml.CharData:
			if len(stack) > 0 && stack[len(stack)-1] {
				out.WriteString(escapeXMLText(string(t)))
			}
		}
	}
	res := out.String()
	if res == "" {
		return nil
	}
	return &res
}

// CleanQuestionPreviewText strips raw LaTeX commands for delete-preview dialog summaries,
// matching apps/web/src/features/papers/QuestionDeleteDialog.tsx cleanQuestionPreviewText.
func CleanQuestionPreviewText(raw string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 36
	}
	if strings.TrimSpace(raw) == "" {
		return "题干待补全"
	}
	s := raw
	for _, repl := range previewSymbolReplacers {
		s = repl.re.ReplaceAllString(s, repl.rep)
	}
	s = rePreviewDeg.ReplaceAllString(s, "°")
	s = rePreviewFracBB.ReplaceAllString(s, "$1/$2")
	s = rePreviewFracBC.ReplaceAllString(s, "$1/$2")
	s = rePreviewFracCB.ReplaceAllString(s, "$1/$2")
	s = rePreviewFracCC.ReplaceAllString(s, "$1/$2")
	s = rePreviewSqrtB.ReplaceAllString(s, "√($1)")
	s = rePreviewSqrtC.ReplaceAllString(s, "√$1")
	s = rePreviewLeftDot.ReplaceAllString(s, "")
	s = reSizeCmd.ReplaceAllString(s, "")
	s = rePreviewTextCmd.ReplaceAllString(s, "$1")
	s = reSpaceCmd.ReplaceAllString(s, " ")
	s = preservePreviewFuncNames(s)
	s = rePreviewCmd.ReplaceAllString(s, "")
	s = strings.NewReplacer("$", "", "{", "", "}", "").Replace(s)
	s = rePreviewSymGap.ReplaceAllString(s, "$1$2")
	s = strings.TrimSpace(reMultiSpace.ReplaceAllString(s, " "))
	if s == "" {
		return "题干待补全"
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimRight(string(runes[:maxRunes]), " ") + "…"
}

func preservePreviewFuncNames(s string) string {
	locs := rePreviewFuncCmd.FindAllStringIndex(s, -1)
	if len(locs) == 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if end < len(s) {
			c := s[end]
			if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') {
				continue
			}
		}
		b.WriteString(s[last:start])
		b.WriteString(s[start+1 : end])
		last = end
	}
	b.WriteString(s[last:])
	return b.String()
}

// decodeInlineFigure validates base64 (or data:image/...;base64,... URL) and magic bytes for JPEG/PNG/WebP up to maxBytes.
func decodeInlineFigure(rawB64 string, maxBytes int) (buf []byte, mime, ext string, err error) {
	cleaned := strings.TrimSpace(rawB64)
	if cleaned == "" {
		return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
	}
	if strings.HasPrefix(strings.ToLower(cleaned), "data:") {
		comma := strings.IndexByte(cleaned, ',')
		if comma <= 5 {
			return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
		}
		header := strings.ToLower(strings.TrimSpace(cleaned[:comma]))
		if !strings.HasSuffix(header, ";base64") {
			return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
		}
		mediaType := strings.TrimPrefix(strings.TrimSuffix(header, ";base64"), "data:")
		switch mediaType {
		case "image/jpeg", "image/jpg", "image/png", "image/webp":
		default:
			return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
		}
		cleaned = cleaned[comma+1:]
	}
	cleaned = strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(cleaned, "\n", ""), "\r", ""), " ", "")
	if cleaned == "" {
		return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
	}
	buf, err = base64.StdEncoding.DecodeString(cleaned)
	if err != nil || len(buf) == 0 || len(buf) > maxBytes {
		return nil, "", "", errBad("图片大小超出限制或编码无效（最大 6 MB）")
	}
	switch {
	case len(buf) >= 3 && buf[0] == 0xff && buf[1] == 0xd8 && buf[2] == 0xff:
		return buf, "image/jpeg", "jpg", nil
	case len(buf) >= 8 && bytes.Equal(buf[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}):
		return buf, "image/png", "png", nil
	case len(buf) >= 12 && string(buf[:4]) == "RIFF" && string(buf[8:12]) == "WEBP":
		return buf, "image/webp", "webp", nil
	default:
		return nil, "", "", errBad("图片格式无效，仅支持 JPEG / PNG / WebP")
	}
}
