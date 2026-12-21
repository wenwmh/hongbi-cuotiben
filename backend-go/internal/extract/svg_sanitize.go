package extract

import (
	"bytes"
	"encoding/xml"
	"io"
	"regexp"
	"strings"
)

const maxSVGInputBytes = 100_000

var (
	svgAllowedTags = map[string]struct{}{
		"svg": {}, "g": {}, "defs": {}, "path": {}, "circle": {}, "ellipse": {},
		"line": {}, "polyline": {}, "polygon": {}, "rect": {}, "text": {}, "tspan": {},
		"title": {}, "desc": {}, "marker": {}, "clipPath": {},
		"linearGradient": {}, "radialGradient": {}, "stop": {},
	}
	svgAllowedAttrs = map[string]struct{}{
		"id": {}, "viewBox": {}, "width": {}, "height": {}, "x": {}, "y": {},
		"x1": {}, "y1": {}, "x2": {}, "y2": {}, "cx": {}, "cy": {}, "r": {}, "rx": {}, "ry": {},
		"dx": {}, "dy": {}, "points": {}, "d": {}, "fill": {}, "stroke": {},
		"stroke-width": {}, "stroke-dasharray": {}, "stroke-linecap": {}, "stroke-linejoin": {},
		"fill-rule": {}, "transform": {}, "opacity": {}, "fill-opacity": {}, "stroke-opacity": {},
		"text-anchor": {}, "dominant-baseline": {}, "font-size": {}, "font-weight": {}, "font-family": {},
		"offset": {}, "stop-color": {}, "stop-opacity": {},
		"marker-width": {}, "marker-height": {}, "markerWidth": {}, "markerHeight": {},
		"refX": {}, "refY": {}, "orient": {}, "marker-end": {}, "marker-start": {}, "clip-path": {},
	}
	reSVGUnsafeVal = regexp.MustCompile(`(?i)[\\<>]|javascript\s*:|data\s*:|https?\s*:|//`)
	reSVGUrlCall   = regexp.MustCompile(`(?i)url\s*\(`)
	reSVGSafeLocal = regexp.MustCompile(`^url\(#[\w.-]+\)$`)
)

// SanitizeSVG parses SVG strictly as XML (rejecting DTD/entities) and emits passive geometry/text only.
func SanitizeSVG(input string) string {
	trimmed := strings.TrimSpace(input)
	if trimmed == "" || len(trimmed) > maxSVGInputBytes {
		return ""
	}
	dec := xml.NewDecoder(strings.NewReader(trimmed))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var out strings.Builder
	out.Grow(len(trimmed))
	var stack []bool
	sawRoot := false

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.Directive:
			// Reject any DOCTYPE / ENTITY / DTD declarations.
			return ""
		case xml.StartElement:
			name := t.Name.Local
			isRoot := len(stack) == 0
			if isRoot {
				if sawRoot || name != "svg" {
					return ""
				}
				sawRoot = true
			}
			_, tagOK := svgAllowedTags[name]
			allowed := tagOK && (isRoot || stack[len(stack)-1])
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
				if attr.Name.Space != "" && attr.Name.Space != "http://www.w3.org/2000/svg" {
					continue
				}
				key := attr.Name.Local
				if _, ok := svgAllowedAttrs[key]; !ok {
					continue
				}
				val := attr.Value
				if reSVGUnsafeVal.MatchString(val) {
					continue
				}
				if reSVGUrlCall.MatchString(val) && !reSVGSafeLocal.MatchString(strings.TrimSpace(val)) {
					continue
				}
				out.WriteByte(' ')
				out.WriteString(key)
				out.WriteString(`="`)
				writeEscapedXML(&out, val)
				out.WriteByte('"')
			}
			out.WriteByte('>')
		case xml.CharData:
			if len(stack) > 0 && stack[len(stack)-1] {
				writeEscapedXML(&out, string(t))
			}
		case xml.EndElement:
			if len(stack) == 0 {
				return ""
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
	if !sawRoot || len(stack) != 0 {
		return ""
	}
	return strings.TrimSpace(out.String())
}

func writeEscapedXML(dst *strings.Builder, s string) {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	dst.WriteString(buf.String())
}
