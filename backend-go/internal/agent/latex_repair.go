package agent

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

var (
	reFormFeedLatex = regexp.MustCompile(`\x0c(rac|orall)`)
	reBackspLatex   = regexp.MustCompile(`\x08(eta|inom|ar|ig|egin|matrix|old)`)
	reCarriageLatex = regexp.MustCompile(`\x0d(ight|ho|angle)`)
	reNewlineLatex  = regexp.MustCompile(`\x0a(eq|abla|otin|atural|u([^a-z]|$))`)
	reTabLatex      = regexp.MustCompile(`\x09(heta|ext|imes|anh?([^a-z]|$)|au([^a-z]|$)|o([^a-z]|$)|riangle)`)
	reLatexRoot     = regexp.MustCompile(`^(?:f(?:rac|orall)|b(?:eta|inom|ar|ig|egin|matrix|old)|r(?:ight|ho|angle)|t(?:heta|ext|imes|anh?(?:[^a-z]|$)|au(?:[^a-z]|$)|o(?:[^a-z]|$)|riangle)|n(?:eq|abla|otin|atural|u(?:[^a-z]|$)))`)
	reHex4          = regexp.MustCompile(`^[0-9a-fA-F]{4}$`)
	reThinkClosed   = regexp.MustCompile(`(?is)<think>.*?</think>`)
	reThinkOpen     = regexp.MustCompile(`(?i)<think>`)
	reJSONFence     = regexp.MustCompile("(?is)```json\\s*(.*?)```")
	reGenericFence  = regexp.MustCompile("(?s)```(?:\\w*)\\s*(.*?)```")
)

// RepairLatexControlChars recursively restores single-backslash LaTeX commands accidentally
// consumed as JSON control characters (\f -> \frac, \b -> \beta/\begin, \r -> \right, \t -> \times/\theta).
func RepairLatexControlChars(v any) any {
	switch x := v.(type) {
	case string:
		return repairLatexString(x)
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = RepairLatexControlChars(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = RepairLatexControlChars(val)
		}
		return out
	default:
		return v
	}
}

func repairLatexString(s string) string {
	if !strings.ContainsAny(s, "\x08\x09\x0a\x0c\x0d") {
		return s
	}
	s = reFormFeedLatex.ReplaceAllString(s, `\f$1`)
	s = reBackspLatex.ReplaceAllString(s, `\b$1`)
	s = reCarriageLatex.ReplaceAllString(s, `\r$1`)
	s = reNewlineLatex.ReplaceAllString(s, `\n$1`)
	s = reTabLatex.ReplaceAllString(s, `\t$1`)
	return s
}

func isValidJSONEscape(b byte) bool {
	switch b {
	case '"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u':
		return true
	default:
		return false
	}
}

// RepairJSONBackslashes escapes unescaped LaTeX backslashes inside JSON string literals
// (including \neq, \frac, \times, \begin, \right, \alpha) without doubling valid \\ escapes.
func RepairJSONBackslashes(raw string) string {
	var b strings.Builder
	b.Grow(len(raw) + 16)
	inString := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if !inString {
			b.WriteByte(ch)
			if ch == '"' {
				inString = true
			}
			continue
		}
		if ch == '"' {
			b.WriteByte(ch)
			inString = false
			continue
		}
		if ch != '\\' {
			rest := raw[i+1:]
			switch ch {
			case '\x0c':
				if strings.HasPrefix(rest, "rac") || strings.HasPrefix(rest, "orall") {
					b.WriteString(`\\f`)
				} else {
					b.WriteString(`\f`)
				}
			case '\x08':
				if hasAnyPrefix(rest, "eta", "inom", "ar", "ig", "egin", "matrix", "old") {
					b.WriteString(`\\b`)
				} else {
					b.WriteString(`\b`)
				}
			case '\x0d':
				if hasAnyPrefix(rest, "ight", "ho", "angle") {
					b.WriteString(`\\r`)
				} else {
					b.WriteString(`\r`)
				}
			case '\x09':
				if reLatexRoot.MatchString("t" + rest) {
					b.WriteString(`\\t`)
				} else {
					b.WriteString(`\t`)
				}
			default:
				b.WriteByte(ch)
			}
			continue
		}
		if i+1 >= len(raw) {
			b.WriteString(`\\`)
			continue
		}
		next := raw[i+1]
		if next == '\\' {
			b.WriteString(`\\`)
			i++
			continue
		}
		if next == '"' || next == '/' {
			b.WriteByte('\\')
			b.WriteByte(next)
			i++
			continue
		}
		if next == 'u' {
			if i+6 <= len(raw) && reHex4.MatchString(raw[i+2:i+6]) {
				b.WriteString(raw[i : i+6])
				i += 5
			} else {
				b.WriteString(`\\u`)
				i++
			}
			continue
		}
		rest := raw[i+1:]
		if !isValidJSONEscape(next) || reLatexRoot.MatchString(rest) {
			b.WriteString(`\\`)
			b.WriteByte(next)
			i++
			continue
		}
		b.WriteByte('\\')
		b.WriteByte(next)
		i++
	}
	return b.String()
}

func hasAnyPrefix(s string, prefixes ...string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}

// ParseJSONWithLatexRepair parses JSON with automatic LaTeX single-backslash recovery.
func ParseJSONWithLatexRepair(candidate string) (any, bool) {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return nil, false
	}
	var out any
	if err := json.Unmarshal([]byte(trimmed), &out); err == nil {
		return RepairLatexControlChars(out), true
	}
	repaired := RepairJSONBackslashes(trimmed)
	if err := json.Unmarshal([]byte(repaired), &out); err == nil {
		return RepairLatexControlChars(out), true
	}
	return nil, false
}

// ExtractJSONFallback leniently extracts the outermost JSON object from assistant text when
// a model emitted JSON prose instead of invoking submit_result.
func ExtractJSONFallback(text string) (any, error) {
	cleaned := stripThinkTags(text)
	jsonFences := reJSONFence.FindAllStringSubmatch(cleaned, -1)
	for i := len(jsonFences) - 1; i >= 0; i-- {
		if v, ok := ParseJSONWithLatexRepair(jsonFences[i][1]); ok {
			return v, nil
		}
	}
	genFences := reGenericFence.FindAllStringSubmatch(cleaned, -1)
	for i := len(genFences) - 1; i >= 0; i-- {
		if v, ok := ParseJSONWithLatexRepair(genFences[i][1]); ok {
			return v, nil
		}
	}
	if v, ok := ParseJSONWithLatexRepair(cleaned); ok {
		return v, nil
	}
	balanced := extractBalancedJSONObjects(cleaned)
	for i := len(balanced) - 1; i >= 0; i-- {
		if v, ok := ParseJSONWithLatexRepair(balanced[i]); ok {
			return v, nil
		}
	}
	return nil, errors.New("模型未通过 submit_result 提交结果，且文本中未包含合法 JSON")
}

func stripThinkTags(text string) string {
	cleaned := strings.TrimSpace(reThinkClosed.ReplaceAllString(text, ""))
	loc := reThinkOpen.FindStringIndex(cleaned)
	if loc != nil {
		before := strings.TrimSpace(cleaned[:loc[0]])
		after := strings.TrimSpace(cleaned[loc[1]:])
		if strings.Contains(before, "{") {
			return before
		}
		return after
	}
	return cleaned
}

func extractBalancedJSONObjects(text string) []string {
	var results []string
	depth := 0
	start := -1
	inString := false
	escaped := false
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if inString {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inString = false
			}
			continue
		}
		if ch == '"' {
			inString = true
			continue
		}
		if ch == '{' {
			if depth == 0 {
				start = i
			}
			depth++
		} else if ch == '}' && depth > 0 {
			depth--
			if depth == 0 && start >= 0 {
				results = append(results, text[start:i+1])
				start = -1
			}
		}
	}
	return results
}

// StripJSONSchemaMeta strips $schema and converts const -> enum for cross-provider schema compat.
func StripJSONSchemaMeta(v any) any {
	switch x := v.(type) {
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = StripJSONSchemaMeta(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if k == "$schema" {
				continue
			}
			out[k] = StripJSONSchemaMeta(val)
		}
		if c, hasConst := out["const"]; hasConst {
			if _, hasEnum := out["enum"]; !hasEnum {
				switch c.(type) {
				case string, float64, int:
					out["enum"] = []any{c}
					delete(out, "const")
				}
			}
		}
		return out
	default:
		return v
	}
}
