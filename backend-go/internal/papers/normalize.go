package papers

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"io"
	"regexp"
	"strconv"
	"strings"

	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"golang.org/x/text/unicode/norm"
)

var (
	reNormSpaces    = regexp.MustCompile(`\s+`)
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

func NormalizeLatexForSearch(latex string, knowledgePoints []string) string {
	return agent.NormalizeLatexForSearch(latex, knowledgePoints)
}

func LocalTextEmbeddingVectorLiteral(text string) string {
	return pgvector.NewVector(agent.LocalTextEmbedding1536(text)).String()
}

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
