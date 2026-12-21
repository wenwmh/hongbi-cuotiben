package papers

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/xml"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

const embeddingDim = 1536

var (
	reNormSpaces    = regexp.MustCompile(`\s+`)
	reNormLatexCmds = regexp.MustCompile(`\\(?:left|right|displaystyle|quad|qquad)(?:[^A-Za-z]|$)|\\[,;!]`)
	reNormTimes     = regexp.MustCompile(`\\times\b`)
	reNormDiv       = regexp.MustCompile(`\\div\b`)
	reEmbedTokens   = regexp.MustCompile(`\\[a-z]+|[a-z0-9_]+|[\x{4e00}-\x{9fff}]+|[+\-*/=<>^_()]`)
	reDoubleParenNo = regexp.MustCompile(`\(\((\d+)\)\)`)
	reSvgBadAttrVal = regexp.MustCompile(`(?i)[\\<>]|javascript\s*:|data\s*:|https?\s*:|//`)
	reSvgURL        = regexp.MustCompile(`(?i)url\s*\(`)
	reSvgSafeURL    = regexp.MustCompile(`^url\(#[\w.-]+\)$`)
)

var allowedSVGTags = map[string]bool{
	"svg": true, "g": true, "defs": true, "path": true, "circle": true,
	"ellipse": true, "line": true, "polyline": true, "polygon": true, "rect": true,
	"text": true, "tspan": true, "title": true, "desc": true, "marker": true,
	"clipPath": true, "linearGradient": true, "radialGradient": true, "stop": true,
}

var allowedSVGAttrs = map[string]bool{
	"id": true, "viewBox": true, "width": true, "height": true,
	"x": true, "y": true, "x1": true, "y1": true, "x2": true, "y2": true,
	"cx": true, "cy": true, "r": true, "rx": true, "ry": true, "dx": true, "dy": true,
	"points": true, "d": true, "fill": true, "stroke": true, "stroke-width": true,
	"stroke-dasharray": true, "stroke-linecap": true, "stroke-linejoin": true,
	"fill-rule": true, "transform": true, "opacity": true, "fill-opacity": true,
	"stroke-opacity": true, "text-anchor": true, "dominant-baseline": true,
	"font-size": true, "font-weight": true, "font-family": true, "offset": true,
	"stop-color": true, "stop-opacity": true, "marker-width": true, "marker-height": true,
	"markerWidth": true, "markerHeight": true, "refX": true, "refY": true,
	"orient": true, "marker-end": true, "marker-start": true, "clip-path": true,
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// NormalizeQuestionNo matches packages/schema/src/questionNo.ts.
func NormalizeQuestionNo(no string) string {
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
	s = reNormSpaces.ReplaceAllString(s, "")
	return reDoubleParenNo.ReplaceAllString(s, "($1)")
}

// NormalizeLatexForSearch matches packages/grading-core/src/latex.ts.
func NormalizeLatexForSearch(latex string, knowledgePoints []string) string {
	parts := make([]string, 0, 1+len(knowledgePoints))
	parts = append(parts, latex)
	parts = append(parts, knowledgePoints...)
	s := norm.NFKC.String(strings.Join(parts, " "))
	s = reNormLatexCmds.ReplaceAllStringFunc(s, func(m string) string {
		if len(m) > 0 {
			last := m[len(m)-1]
			if last != '!' && last != ',' && last != ';' && !((last >= 'A' && last <= 'Z') || (last >= 'a' && last <= 'z')) {
				return string(last)
			}
		}
		return ""
	})
	s = reNormTimes.ReplaceAllString(s, "*")
	s = reNormDiv.ReplaceAllString(s, "/")
	s = strings.ReplaceAll(s, "$", "")
	return strings.TrimSpace(reNormSpaces.ReplaceAllString(s, " "))
}

// LocalTextEmbeddingVectorLiteral returns a pgvector literal string matching localTextEmbedding1536.
func LocalTextEmbeddingVectorLiteral(text string) string {
	normText := strings.ToLower(NormalizeLatexForSearch(text, nil))
	feats := make(map[string]float64)
	for _, tok := range reEmbedTokens.FindAllString(normText, -1) {
		runes := []rune(tok)
		if len(runes) > 0 && runes[0] >= '\u4e00' && runes[0] <= '\u9fff' {
			for i := 0; i < len(runes); i++ {
				feats["c1:"+string(runes[i])] += 0.6
				if i+1 < len(runes) {
					feats["c2:"+string(runes[i:i+2])] += 1.4
				}
				if i+2 < len(runes) {
					feats["c3:"+string(runes[i:i+3])] += 1.8
				}
			}
		} else if strings.HasPrefix(tok, `\`) {
			feats["m:"+tok] += 1.6
		} else {
			feats["w:"+tok] += 1.2
		}
	}
	if len(feats) == 0 {
		r := []rune(normText)
		if len(r) > 64 {
			r = r[:64]
		}
		fb := string(r)
		if fb == "" {
			fb = "_"
		}
		feats["fallback:"+fb] = 1
	}
	vec := make([]float64, embeddingDim)
	for feat, count := range feats {
		w := 1 + math.Log(count)
		sum := sha256.Sum256([]byte(feat))
		v1 := binary.LittleEndian.Uint32(sum[0:4])
		v2 := binary.LittleEndian.Uint32(sum[4:8])
		s1 := 1.0
		if v1&0x10000 != 0 {
			s1 = -1.0
		}
		s2 := 1.0
		if v2&0x10000 != 0 {
			s2 = -1.0
		}
		vec[v1%embeddingDim] += s1 * w
		vec[v2%embeddingDim] += s2 * w * 0.5
	}
	var sq float64
	for _, v := range vec {
		sq += v * v
	}
	n := math.Sqrt(sq)
	if n <= 0 || math.IsNaN(n) || math.IsInf(n, 0) {
		return ""
	}
	var b strings.Builder
	b.Grow(embeddingDim * 12)
	b.WriteByte('[')
	for i, v := range vec {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatFloat(v/n, 'g', 7, 32))
	}
	b.WriteByte(']')
	return b.String()
}

// SanitizeSVG parses XML and emits only passive geometry/text in the SVG namespace.
func SanitizeSVG(input *string) *string {
	if input == nil || *input == "" || len(*input) > 100000 {
		return nil
	}
	dec := xml.NewDecoder(strings.NewReader(*input))
	dec.Strict = true
	var out strings.Builder
	var stack []bool
	escape := func(s string) string {
		r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
		return r.Replace(s)
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		switch t := tok.(type) {
		case xml.Directive:
			if strings.Contains(strings.ToUpper(string(t)), "DOCTYPE") {
				return nil
			}
		case xml.StartElement:
			name := t.Name.Local
			root := len(stack) == 0
			if root && name != "svg" {
				return nil
			}
			allowed := allowedSVGTags[name] && (root || stack[len(stack)-1])
			stack = append(stack, allowed)
			if !allowed {
				continue
			}
			out.WriteByte('<')
			out.WriteString(name)
			if root {
				out.WriteString(` xmlns="http://www.w3.org/2000/svg"`)
			}
			for _, a := range t.Attr {
				k := a.Name.Local
				if !allowedSVGAttrs[k] || reSvgBadAttrVal.MatchString(a.Value) {
					continue
				}
				if reSvgURL.MatchString(a.Value) && !reSvgSafeURL.MatchString(strings.TrimSpace(a.Value)) {
					continue
				}
				out.WriteByte(' ')
				out.WriteString(k)
				out.WriteString(`="`)
				out.WriteString(escape(a.Value))
				out.WriteByte('"')
			}
			out.WriteByte('>')
		case xml.CharData:
			if len(stack) > 0 && stack[len(stack)-1] {
				out.WriteString(escape(string(t)))
			}
		case xml.EndElement:
			if len(stack) == 0 {
				return nil
			}
			allowed := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if allowed {
				out.WriteString("</")
				out.WriteString(t.Name.Local)
				out.WriteByte('>')
			}
		}
	}
	if len(stack) != 0 || out.Len() == 0 {
		return nil
	}
	res := out.String()
	return &res
}
