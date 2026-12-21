package exports

import "strings"

// SanitizeMarkdownText escapes raw HTML tags outside math delimiters ($...$, $$...$$,
// \(...\), \[...\]) and inline code spans (`...`) so desktop Markdown readers (Typora,
// Obsidian, VS Code) cannot execute XSS or load external tracking beacons while math
// comparisons such as $x < y$ remain untouched.
func SanitizeMarkdownText(s string) string {
	clean := StripControlChars(s)
	if !strings.ContainsRune(clean, '<') {
		return clean
	}
	var b strings.Builder
	b.Grow(len(clean) + 16)
	n := len(clean)
	for i := 0; i < n; {
		ch := clean[i]
		// Preserve inline backtick code spans verbatim
		if ch == '`' {
			ticks := 0
			for i+ticks < n && clean[i+ticks] == '`' {
				ticks++
			}
			closePos := strings.Index(clean[i+ticks:], strings.Repeat("`", ticks))
			if closePos >= 0 {
				end := i + ticks + closePos + ticks
				b.WriteString(clean[i:end])
				i = end
				continue
			}
			b.WriteString(clean[i : i+ticks])
			i += ticks
			continue
		}
		// Preserve math spans so $x < y$ is never mangled, while still neutralizing HTML tags inside math
		if ch == '$' && (i == 0 || clean[i-1] != '\\') {
			isDouble := i+1 < n && clean[i+1] == '$'
			dLen := 1
			if isDouble {
				dLen = 2
			}
			closeIdx := findMatchingDollar(clean, i+dLen, isDouble)
			if closeIdx >= 0 {
				end := closeIdx + dLen
				b.WriteString(neutralizeHTMLTagsInMath(clean[i:end]))
				i = end
				continue
			}
		}
		if ch == '\\' && i+1 < n && (clean[i+1] == '(' || clean[i+1] == '[') {
			closeD := `\)`
			if clean[i+1] == '[' {
				closeD = `\]`
			}
			closeIdx := findMatchingSlashDelim(clean, i+2, closeD)
			if closeIdx >= 0 {
				end := closeIdx + 2
				b.WriteString(neutralizeHTMLTagsInMath(clean[i:end]))
				i = end
				continue
			}
		}
		if ch == '<' {
			b.WriteString("&lt;")
			i++
			continue
		}
		b.WriteByte(ch)
		i++
	}
	return b.String()
}

func neutralizeHTMLTagsInMath(seg string) string {
	if !strings.ContainsRune(seg, '<') {
		return seg
	}
	var b strings.Builder
	b.Grow(len(seg) + 8)
	n := len(seg)
	for i := 0; i < n; i++ {
		if seg[i] == '<' && looksLikeHTMLTagStart(seg, i) {
			b.WriteString("&lt;")
			continue
		}
		b.WriteByte(seg[i])
	}
	return b.String()
}

func looksLikeHTMLTagStart(s string, lt int) bool {
	n := len(s)
	if lt+1 >= n {
		return false
	}
	nxt := s[lt+1]
	if nxt == '!' || nxt == '/' || nxt == '?' {
		return true
	}
	if !isASCIIAlpha(nxt) {
		return false
	}
	j := lt + 1
	for j < n && (isASCIIAlpha(s[j]) || (s[j] >= '0' && s[j] <= '9') || s[j] == '-') {
		j++
	}
	tagLen := j - (lt + 1)
	if j >= n {
		return false
	}
	delim := s[j]
	if delim == ' ' || delim == '\t' || delim == '\n' || delim == '/' {
		return true
	}
	return delim == '>' && tagLen >= 2
}

// EscapeMarkdownAlt sanitizes image alt text for ![alt](path) so untrusted labels
// cannot break out of Markdown image syntax or inject remote URLs/HTML.
func EscapeMarkdownAlt(s string) string {
	clean := StripControlChars(s)
	clean = strings.NewReplacer(
		"\r", " ",
		"\n", " ",
		"[", "【",
		"]", "】",
		"(", "（",
		")", "）",
		"!", "",
		"<", "&lt;",
		">", "&gt;",
	).Replace(clean)
	return strings.TrimSpace(reMultiSpace.ReplaceAllString(clean, " "))
}
