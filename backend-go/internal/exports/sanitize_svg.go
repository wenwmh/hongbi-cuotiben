package exports

import (
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"strings"
)

const maxSVGBytes = 100_000

var (
	svgAllowedTags = map[string]struct{}{
		"svg": {}, "g": {}, "defs": {}, "path": {}, "circle": {}, "ellipse": {},
		"line": {}, "polyline": {}, "polygon": {}, "rect": {}, "text": {}, "tspan": {},
		"title": {}, "desc": {}, "marker": {}, "clipPath": {}, "linearGradient": {},
		"radialGradient": {}, "stop": {},
	}

	svgAllowedAttrs = map[string]struct{}{
		"id": {}, "viewBox": {}, "width": {}, "height": {}, "x": {}, "y": {},
		"x1": {}, "y1": {}, "x2": {}, "y2": {}, "cx": {}, "cy": {}, "r": {},
		"rx": {}, "ry": {}, "dx": {}, "dy": {}, "points": {}, "d": {},
		"fill": {}, "stroke": {}, "stroke-width": {}, "stroke-dasharray": {},
		"stroke-linecap": {}, "stroke-linejoin": {}, "fill-rule": {}, "transform": {},
		"opacity": {}, "fill-opacity": {}, "stroke-opacity": {}, "text-anchor": {},
		"dominant-baseline": {}, "font-size": {}, "font-weight": {}, "font-family": {},
		"offset": {}, "stop-color": {}, "stop-opacity": {}, "marker-width": {},
		"marker-height": {}, "markerWidth": {}, "markerHeight": {}, "refX": {},
		"refY": {}, "orient": {}, "marker-end": {}, "marker-start": {}, "clip-path": {},
	}

	reSVGUnsafeVal = regexp.MustCompile(`(?i)[\\<>]|javascript\s*:|vbscript\s*:|data\s*:|https?\s*:|//`)
	reSVGURLCall   = regexp.MustCompile(`(?i)url\s*\(`)
	reSVGSafeURL   = regexp.MustCompile(`^url\(#[\w.-]+\)$`)
)

// SanitizeSVG parses raw SVG XML and emits only passive geometry/text elements
// in the SVG namespace, blocking scripts, event handlers, foreignObject, DTDs,
// and external URLs. Returns "" if invalid or empty.
func SanitizeSVG(input string) string {
	trimmed := strings.TrimSpace(input)
	if trimmed == "" || len(trimmed) > maxSVGBytes {
		return ""
	}
	dec := xml.NewDecoder(strings.NewReader(trimmed))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var out bytes.Buffer
	var stack []bool
	sawRoot := false
	hasDrawing := false

	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.Directive:
			return ""
		case xml.ProcInst:
			if !strings.EqualFold(t.Target, "xml") {
				return ""
			}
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
			// A stripped raster or script alone leaves an empty SVG shell.
			switch name {
			case "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "text":
				hasDrawing = true
			}
			out.WriteByte('<')
			out.WriteString(name)
			if isRoot {
				out.WriteString(` xmlns="http://www.w3.org/2000/svg"`)
			}
			for _, attr := range t.Attr {
				if attr.Name.Space != "" {
					continue
				}
				key := attr.Name.Local
				if _, ok := svgAllowedAttrs[key]; !ok {
					continue
				}
				val := strings.TrimSpace(attr.Value)
				if reSVGUnsafeVal.MatchString(val) {
					continue
				}
				if reSVGURLCall.MatchString(val) && !reSVGSafeURL.MatchString(val) {
					continue
				}
				out.WriteByte(' ')
				out.WriteString(key)
				out.WriteString(`="`)
				writeXMLEscaped(&out, val)
				out.WriteByte('"')
			}
			out.WriteByte('>')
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
		case xml.CharData:
			if len(stack) > 0 && stack[len(stack)-1] {
				writeXMLEscaped(&out, string(t))
			}
		}
	}
	if !sawRoot || !hasDrawing || len(stack) != 0 {
		return ""
	}
	return out.String()
}

func writeXMLEscaped(w *bytes.Buffer, s string) {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '&':
			w.WriteString("&amp;")
		case '<':
			w.WriteString("&lt;")
		case '>':
			w.WriteString("&gt;")
		case '"':
			w.WriteString("&quot;")
		default:
			w.WriteByte(s[i])
		}
	}
}
