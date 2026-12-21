package exports

import (
	"strings"
	"unicode/utf8"
)

var (
	dangerousTeXCommands = map[string]struct{}{
		// File I/O, shell escape, and engine extensions
		"input": {}, "include": {}, "includeonly": {}, "InputIfFileExists": {}, "IfFileExists": {},
		"write": {}, "immediate": {}, "openin": {}, "openout": {}, "closein": {}, "closeout": {},
		"read": {}, "readline": {}, "newwrite": {}, "newread": {}, "verbatiminput": {}, "lstinputlisting": {},
		"ShellEscape": {}, "pdfshellescape": {}, "directlua": {}, "latelua": {}, "luaexec": {},
		"special": {}, "XeTeXpdffile": {}, "XeTeXpicfile": {}, "XeTeXinputencoding": {}, "XeTeXdefaultencoding": {},
		"pdffiledump": {}, "pdffilesize": {}, "pdfmdfivesum": {}, "filesize": {}, "mdfivesum": {}, "filemoddate": {},
		"includegraphics": {}, "pgfdeclareimage": {}, "pgfimage": {}, "pgfuseimage": {}, "pgfplotstableread": {},
		// Dynamic token synthesis, macro redefinition, and expl3 switches
		"catcode": {}, "csname": {}, "endcsname": {}, "UseName": {}, "ExpandArgs": {},
		"ExplSyntaxOn": {}, "ExplSyntaxOff": {}, "makeatletter": {}, "makeatother": {},
		"def": {}, "edef": {}, "gdef": {}, "xdef": {}, "let": {}, "futurelet": {}, "expandafter": {},
		"lccode": {}, "uccode": {}, "lowercase": {}, "uppercase": {}, "chardef": {}, "mathchardef": {},
		"toks": {}, "toksdef": {}, "newtoks": {}, "string": {}, "meaning": {}, "scantokens": {},
		"afterassignment": {}, "aftergroup": {}, "detokenize": {}, "jobname": {},
		"newcommand": {}, "renewcommand": {}, "providecommand": {}, "DeclareRobustCommand": {},
		"NewDocumentCommand": {}, "RenewDocumentCommand": {}, "ProvideDocumentCommand": {},
		"DeclareDocumentCommand": {}, "NewExpandableDocumentCommand": {}, "DeclareExpandableDocumentCommand": {},
		// Package/class loading and document lifecycle hijacking
		"usepackage": {}, "RequirePackage": {}, "documentclass": {}, "LoadClass": {}, "LoadClassWithOptions": {},
		"PassOptionsToPackage": {}, "PassOptionsToClass": {}, "AtBeginDocument": {}, "AtEndDocument": {},
		"everypar": {}, "everyeof": {}, "output": {}, "shipout": {},
		"batchmode": {}, "nonstopmode": {}, "scrollmode": {}, "errorstopmode": {},
		"loop": {}, "repeat": {}, "endinput": {}, "dump": {}, "bye": {}, "stop": {},
		"globaldefs": {}, "tracingall": {}, "show": {}, "showthe": {},
	}

	dangerousTeXEnvs = map[string]struct{}{
		"document": {}, "filecontents": {}, "filecontents*": {},
		"verbatim": {}, "verbatim*": {}, "lstlisting": {},
		"luacode": {}, "luacode*": {},
	}

	texMathEnvs = map[string]struct{}{
		"equation": {}, "equation*": {}, "align": {}, "align*": {},
		"gather": {}, "gather*": {}, "multline": {}, "multline*": {},
		"eqnarray": {}, "eqnarray*": {},
	}

	texTextInMathCmds = map[string]struct{}{
		"text": {}, "mbox": {}, "textrm": {}, "textbf": {}, "textit": {}, "textsf": {}, "texttt": {},
	}
)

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

// SanitizeLaTeXContent runs a dual-mode (text/math) lexical sanitizer over user/AI LaTeX.
func SanitizeLaTeXContent(s string) string {
	clean := StripControlChars(s)
	return sanitizeTeXSegment(clean, false, 0)
}

func isTeXCmdChar(b byte) bool {
	return isASCIIAlpha(b) || b == '@' || b == '_' || b == ':'
}

func isDangerousCmd(cmd string) bool {
	if strings.ContainsAny(cmd, "@_:") {
		return true
	}
	_, bad := dangerousTeXCommands[cmd]
	return bad
}

func isCircledOrCJK(r rune) bool {
	return (r >= 0x2460 && r <= 0x2473) || (r >= 0x4e00 && r <= 0x9fff) ||
		(r >= 0x3400 && r <= 0x4dbf) || (r >= 0x3000 && r <= 0x303f) || (r >= 0xff00 && r <= 0xffef)
}

func peekBracedEnv(s string, pos int) (envName string, nextPos int, ok bool) {
	i := pos
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i >= len(s) || s[i] != '{' {
		return "", pos, false
	}
	end := strings.IndexByte(s[i+1:], '}')
	if end < 0 {
		return "", pos, false
	}
	return strings.TrimSpace(s[i+1 : i+1+end]), i + 2 + end, true
}

func sanitizeTeXSegment(s string, startMath bool, tabularDepth int) string {
	var b strings.Builder
	b.Grow(len(s) + 16)
	n := len(s)
	mathEnvDepth := 0
	textInMathDepth := 0
	braceDepth := 0
	textInMathStart := -1
	inMath := startMath

	for i := 0; i < n; {
		ch := s[i]

		// Handle math mode delimiters when not inside a math environment
		if !inMath && mathEnvDepth == 0 {
			if ch == '$' {
				delim := "$"
				if i+1 < n && s[i+1] == '$' {
					delim = "$$"
				}
				closeIdx := findMatchingDollar(s, i+len(delim), len(delim) == 2)
				if closeIdx < 0 {
					// Dangling unclosed delimiter: escape literal $ in text mode
					for k := 0; k < len(delim); k++ {
						b.WriteString(`\$`)
					}
					i += len(delim)
					continue
				}
				b.WriteString(delim)
				b.WriteString(sanitizeTeXSegment(s[i+len(delim):closeIdx], true, tabularDepth))
				b.WriteString(delim)
				i = closeIdx + len(delim)
				continue
			}
			if ch == '\\' && i+1 < n && (s[i+1] == '(' || s[i+1] == '[') {
				openD, closeD := `\(`, `\)`
				if s[i+1] == '[' {
					openD, closeD = `\[`, `\]`
				}
				closeIdx := findMatchingSlashDelim(s, i+2, closeD)
				if closeIdx < 0 {
					b.WriteString(string(s[i+1]))
					i += 2
					continue
				}
				b.WriteString(openD)
				b.WriteString(sanitizeTeXSegment(s[i+2:closeIdx], true, tabularDepth))
				b.WriteString(closeD)
				i = closeIdx + 2
				continue
			}
		}

		// Backslash commands & escapes
		if ch == '\\' {
			if i+1 >= n {
				b.WriteString(`\textbackslash{}`)
				i++
				continue
			}
			nxt := s[i+1]
			if isTeXCmdChar(nxt) {
				j := i + 1
				for j < n && isTeXCmdChar(s[j]) {
					j++
				}
				cmd := s[i+1 : j]
				if cmd == "n" {
					if inMath || mathEnvDepth > 0 {
						b.WriteByte(' ')
					} else {
						b.WriteString("\n\n")
					}
					i = j
					continue
				}
				if isDangerousCmd(cmd) {
					b.WriteString("{}")
					i = j
					continue
				}
				if cmd == "begin" || cmd == "end" {
					if envName, nextPos, ok := peekBracedEnv(s, j); ok {
						if _, badEnv := dangerousTeXEnvs[envName]; badEnv {
							b.WriteString("{}")
							i = nextPos
							continue
						}
						if _, isME := texMathEnvs[envName]; isME {
							if cmd == "begin" {
								mathEnvDepth++
							} else if mathEnvDepth > 0 {
								mathEnvDepth--
							}
						}
						if envName == "tabular" || envName == "tabular*" || envName == "array" {
							if cmd == "begin" {
								tabularDepth++
							} else if tabularDepth > 0 {
								tabularDepth--
							}
						}
						b.WriteString(s[i:nextPos])
						i = nextPos
						continue
					}
				}
				if (inMath || mathEnvDepth > 0) && textInMathDepth == 0 {
					if _, isTM := texTextInMathCmds[cmd]; isTM {
						k := j
						for k < n && (s[k] == ' ' || s[k] == '\t') {
							k++
						}
						if k < n && s[k] == '{' {
							textInMathStart = braceDepth
							textInMathDepth = 1
						}
					}
				}
				b.WriteString(s[i:j])
				i = j
				continue
			}
			// Escaped single non-letter character (e.g. \%, \_, \$, \{, \\, \, )
			b.WriteByte('\\')
			b.WriteByte(nxt)
			i += 2
			continue
		}

		if ch == '{' {
			braceDepth++
			b.WriteByte(ch)
			i++
			continue
		}
		if ch == '}' {
			if braceDepth > 0 {
				braceDepth--
			}
			if textInMathDepth > 0 && braceDepth <= textInMathStart {
				textInMathDepth = 0
				textInMathStart = -1
			}
			b.WriteByte(ch)
			i++
			continue
		}

		// TeX ^^ hex escape neutralization (both modes)
		if ch == '^' {
			j := i
			for j < n && s[j] == '^' {
				j++
			}
			count := j - i
			if count >= 2 {
				if inMath || mathEnvDepth > 0 {
					b.WriteString("{}")
				} else {
					b.WriteString(strings.Repeat(`\textasciicircum{}`, count))
				}
				i = j
				continue
			}
			if inMath || mathEnvDepth > 0 {
				b.WriteByte('^')
			} else {
				b.WriteString(`\textasciicircum{}`)
			}
			i++
			continue
		}

		// Bare TeX special characters
		switch ch {
		case '%':
			b.WriteString(`\%`)
			i++
			continue
		case '#':
			b.WriteString(`\#`)
			i++
			continue
		case '&':
			if inMath || mathEnvDepth > 0 || tabularDepth > 0 {
				b.WriteByte('&')
			} else {
				b.WriteString(`\&`)
			}
			i++
			continue
		case '_':
			if (inMath || mathEnvDepth > 0) && textInMathDepth == 0 {
				b.WriteByte('_')
			} else {
				b.WriteString(`\_`)
			}
			i++
			continue
		}

		// Wrap CJK & circled numerals inside math mode into \text{...} to prevent missing glyphs
		if (inMath || mathEnvDepth > 0) && textInMathDepth == 0 && ch >= 0x80 {
			r, size := utf8.DecodeRuneInString(s[i:])
			if isCircledOrCJK(r) {
				start := i
				i += size
				for i < n && s[i] >= 0x80 {
					nr, nsz := utf8.DecodeRuneInString(s[i:])
					if !isCircledOrCJK(nr) {
						break
					}
					i += nsz
				}
				b.WriteString(`\text{`)
				b.WriteString(s[start:i])
				b.WriteByte('}')
				continue
			}
			b.WriteString(s[i : i+size])
			i += size
			continue
		}

		b.WriteByte(ch)
		i++
	}
	return b.String()
}

func findMatchingDollar(s string, start int, isDouble bool) int {
	n := len(s)
	for i := start; i < n; {
		if s[i] == '\\' {
			i += 2
			continue
		}
		if s[i] == '$' {
			if isDouble {
				if i+1 < n && s[i+1] == '$' {
					return i
				}
				i++
				continue
			}
			if i+1 < n && s[i+1] == '$' {
				i += 2
				continue
			}
			return i
		}
		i++
	}
	return -1
}

func findMatchingSlashDelim(s string, start int, closeDelim string) int {
	n := len(s)
	for i := start; i < n; {
		if s[i] == '\\' {
			if i+1 < n && s[i:i+2] == closeDelim {
				return i
			}
			i += 2
			continue
		}
		i++
	}
	return -1
}
