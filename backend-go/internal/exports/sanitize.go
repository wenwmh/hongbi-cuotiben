package exports

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/text/unicode/norm"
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

	dangerousTeXCommands = map[string]struct{}{
		"input": {}, "include": {}, "includeonly": {}, "write": {}, "immediate": {},
		"openin": {}, "openout": {}, "closein": {}, "closeout": {}, "read": {}, "readline": {},
		"newwrite": {}, "newread": {}, "catcode": {}, "csname": {}, "endcsname": {},
		"def": {}, "edef": {}, "gdef": {}, "xdef": {}, "let": {}, "futurelet": {},
		"expandafter": {}, "special": {}, "directlua": {}, "latelua": {}, "luaexec": {},
		"ShellEscape": {}, "pdfshellescape": {}, "verbatiminput": {}, "lstinputlisting": {},
		"includegraphics": {}, "usepackage": {}, "RequirePackage": {}, "documentclass": {},
		"newcommand": {}, "renewcommand": {}, "providecommand": {}, "DeclareRobustCommand": {},
		"AtBeginDocument": {}, "AtEndDocument": {}, "everypar": {}, "everyeof": {},
		"output": {}, "shipout": {}, "batchmode": {}, "nonstopmode": {}, "scrollmode": {},
		"errorstopmode": {}, "makeatletter": {}, "makeatother": {}, "loop": {}, "repeat": {},
		"scantokens": {}, "XeTeXpdffile": {}, "XeTeXpicfile": {}, "pdffiledump": {},
	}
	reTeXDoubleCaret = regexp.MustCompile(`\^{2,}`)

	reSafeZipFigPath = regexp.MustCompile(`^figures/[A-Za-z0-9_.-]+$`)
	reASCIIFigStrip  = regexp.MustCompile(`[^A-Za-z0-9_-]+`)
	reZipSegBad      = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]+`)
	reMultiDots      = regexp.MustCompile(`\.\.+`)
	reHeaderBadChars = regexp.MustCompile(`[\r\n\x00/\\:*?"<>|]`)
	reNonASCIIPrint  = regexp.MustCompile(`[^\x20-\x7e]`)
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
			// Reject <!DOCTYPE ...> and entity declarations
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
	if !sawRoot || len(stack) != 0 {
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

// EscapeTeXText escapes plain non-math text (titles, student names, labels) for XeLaTeX.
func EscapeTeXText(s string) string {
	clean := StripControlChars(s)
	var b strings.Builder
	b.Grow(len(clean) + 16)
	for _, r := range clean {
		switch r {
		case '\\':
			b.WriteString(`\textbackslash{}`)
		case '{':
			b.WriteString(`\{`)
		case '}':
			b.WriteString(`\}`)
		case '%':
			b.WriteString(`\%`)
		case '$':
			b.WriteString(`\$`)
		case '#':
			b.WriteString(`\#`)
		case '&':
			b.WriteString(`\&`)
		case '_':
			b.WriteString(`\_`)
		case '~':
			b.WriteString(`\textasciitilde{}`)
		case '^':
			b.WriteString(`\textasciicircum{}`)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// SanitizeLaTeXContent neutralizes TeX shell/file-read/macro-redefinition primitives
// and ^^ hex escapes inside user/AI LaTeX content while preserving math & CJK.
func SanitizeLaTeXContent(s string) string {
	clean := StripControlChars(s)
	clean = reTeXDoubleCaret.ReplaceAllStringFunc(clean, func(m string) string {
		return strings.Repeat(`\textasciicircum{}`, len(m))
	})
	return neutralizeDangerousTeXCommands(clean, `\textbackslash{}`)
}

// SanitizeTikZBlock blocks dangerous TeX primitives and ^^ escapes inside TikZ code
// while keeping M0-A emit_tikz.py commands intact.
func SanitizeTikZBlock(raw string) string {
	trimmed := strings.TrimSpace(StripControlChars(raw))
	if trimmed == "" {
		return ""
	}
	trimmed = reTeXDoubleCaret.ReplaceAllStringFunc(trimmed, func(m string) string {
		return strings.Repeat(`\textasciicircum{}`, len(m))
	})
	return neutralizeDangerousTeXCommands(trimmed, `% blocked: `)
}

// neutralizeDangerousTeXCommands scans using exact TeX catcode-11 control-word boundaries
// (ASCII letters [A-Za-z]+), so \openout1, \write18, \catcode64 are all caught.
func neutralizeDangerousTeXCommands(s, replacementPrefix string) string {
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	for i := 0; i < n; {
		if s[i] == '\\' && i+1 < n && isASCIIAlpha(s[i+1]) {
			j := i + 1
			for j < n && isASCIIAlpha(s[j]) {
				j++
			}
			cmd := s[i+1 : j]
			if _, bad := dangerousTeXCommands[cmd]; bad {
				b.WriteString(replacementPrefix)
				b.WriteString(cmd)
				i = j
				continue
			}
			b.WriteString(s[i:j])
			i = j
			continue
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

// ContentDispositionAttachment builds an RFC 5987 Content-Disposition attachment header
// matching apps/api/src/context.ts contentDispositionAttachment.
func ContentDispositionAttachment(filename, asciiFallback string) string {
	safeFallback := strings.TrimSpace(reNonASCIIPrint.ReplaceAllString(
		strings.NewReplacer("\r", "_", "\n", "_", `"`, "_", `\`, "_").Replace(asciiFallback),
		"_",
	))
	if safeFallback == "" {
		safeFallback = "download"
	}
	cleaned := reHeaderBadChars.ReplaceAllString(filename, "_")
	cleaned = reMultiSpace.ReplaceAllString(cleaned, " ")
	cleaned = strings.TrimSpace(cleaned)
	cleaned = truncateRunes(cleaned, 120)
	finalName := cleaned
	if finalName == "" {
		finalName = safeFallback
	}
	encoded := encodeRFC5987(finalName)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, safeFallback, encoded)
}

func encodeRFC5987(s string) string {
	// url.PathEscape encodes UTF-8 bytes and spaces as %20; also escape !'()*
	esc := url.PathEscape(s)
	return strings.NewReplacer(
		"!", "%21",
		"'", "%27",
		"(", "%28",
		")", "%29",
		"*", "%2A",
	).Replace(esc)
}

// SanitizeASCIIFigureSegment produces a safe ASCII filename segment for ZIP figure entries.
func SanitizeASCIIFigureSegment(raw, fallback string) string {
	s := norm.NFKC.String(raw)
	s = reMultiDots.ReplaceAllString(s, "_")
	s = reASCIIFigStrip.ReplaceAllString(s, "_")
	s = strings.Trim(s, "_")
	if len(s) > 28 {
		s = s[:28]
	}
	if s == "" {
		return fallback
	}
	return s
}

// SanitizeZipEntrySegment produces a safe UTF-8 filename segment for student ZIP entries.
func SanitizeZipEntrySegment(raw, fallback string) string {
	s := StripControlChars(raw)
	s = reMultiDots.ReplaceAllString(s, "_")
	s = reZipSegBad.ReplaceAllString(s, "_")
	s = reMultiSpace.ReplaceAllString(s, " ")
	s = strings.Trim(s, "._ ")
	if s == "" {
		return fallback
	}
	return truncateRunes(s, 60)
}

// ValidateZipFigurePath ensures a planned figure path stays strictly under figures/.
func ValidateZipFigurePath(relPath string) error {
	if !strings.HasPrefix(relPath, "figures/") ||
		strings.Contains(relPath, "..") ||
		strings.ContainsRune(relPath, '\\') ||
		strings.ContainsRune(relPath, '\x00') ||
		!reSafeZipFigPath.MatchString(relPath) {
		return fmt.Errorf("unsafe figure path rejected: %q", relPath)
	}
	return nil
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	count := 0
	for idx := range s {
		if count == max {
			return s[:idx]
		}
		count++
	}
	return s
}
