package netguard

import (
	"io"
	"net/url"
	"regexp"
	"strings"
)

const maxDiagnosticDetailRunes = 4000

var (
	reURLUserInfo   = regexp.MustCompile(`(?i)(https?://)[^/\s@]+@`)
	reQuerySecret   = regexp.MustCompile(`(?i)((?:\?|&|\\u0026|&amp;|%3f|%26)(?:key|api_key|apikey|token|access_token|auth|secret|signature|sig|x-api-key|x-goog-api-key)(?:=|\\u003d|%3d))[^&\s"'#\\}\]]+`)
	reJSONSecret    = regexp.MustCompile(`(?i)((?:\\?"|')(?:key|api[_-]?key|authorization|x-api-key|x-goog-api-key|access[_-]?token|token|secret|password)(?:\\?"|')\s*:\s*(?:\\?"|'))(?:[^"'\\]|\\[^"'])+((?:\\?"|'))`)
	reBearerBasic   = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[^\s,;'"` + "`" + `&#}\])]+`)
	reHeaderSecret  = regexp.MustCompile(`(?i)(\b(?:authorization|x-api-key|x-goog-api-key|api[-_]?key|access[-_]?token)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;'"` + "`" + `&#}\])]+`)
	reSKDashKey     = regexp.MustCompile(`(?i)\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{4,}\b`)
	rePrefixKey     = regexp.MustCompile(`(?i)\b(?:sk|rk|pk|gsk|xai|ant|hf|nvapi|ghp|gho|glpat)_[A-Za-z0-9_-]{4,}\b`)
	reGoogleAIzaKey = regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{8,}\b`)
	reWhitespace    = regexp.MustCompile(`\s+`)
)

// SanitizeDiagnosticText strips explicit API keys, Authorization headers, URL userinfo/query
// secrets, JSON secret fields, and common provider key prefixes from upstream error messages.
func SanitizeDiagnosticText(raw, secretKey string) string {
	text := strings.TrimSpace(strings.ReplaceAll(raw, "\x00", ""))
	if text == "" {
		return ""
	}

	trimmedKey := strings.TrimSpace(secretKey)
	if trimmedKey != "" {
		for _, needle := range []string{trimmedKey, url.QueryEscape(trimmedKey)} {
			if needle != "" {
				text = strings.ReplaceAll(text, needle, "[REDACTED]")
			}
		}
		keyRunes := []rune(trimmedKey)
		if len(keyRunes) >= 6 {
			half := len(keyRunes) / 2
			if half < 4 {
				half = 4
			}
			text = strings.ReplaceAll(text, string(keyRunes[:half]), "[REDACTED]")
			text = strings.ReplaceAll(text, string(keyRunes[len(keyRunes)-half:]), "[REDACTED]")
		}
	}

	text = reURLUserInfo.ReplaceAllString(text, "${1}[REDACTED]@")
	text = reQuerySecret.ReplaceAllString(text, "${1}[REDACTED]")
	text = reJSONSecret.ReplaceAllString(text, "${1}[REDACTED]${2}")
	text = reBearerBasic.ReplaceAllString(text, "${1} [REDACTED]")
	text = reHeaderSecret.ReplaceAllStringFunc(text, func(match string) string {
		if strings.Contains(match, "[REDACTED]") {
			return match
		}
		loc := reHeaderSecret.FindStringSubmatchIndex(match)
		if len(loc) >= 4 {
			return match[loc[2]:loc[3]] + "[REDACTED]"
		}
		return "[REDACTED]"
	})
	text = reSKDashKey.ReplaceAllString(text, "[REDACTED]")
	text = rePrefixKey.ReplaceAllString(text, "[REDACTED]")
	text = reGoogleAIzaKey.ReplaceAllString(text, "[REDACTED]")
	text = strings.TrimSpace(reWhitespace.ReplaceAllString(text, " "))

	runes := []rune(text)
	if len(runes) > maxDiagnosticDetailRunes {
		return string(runes[:maxDiagnosticDetailRunes]) + "…"
	}
	return text
}

// ReadBounded reads up to maxBytes from r, returning ErrResponseTooLarge if exceeded.
func ReadBounded(r io.Reader, contentLength, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultJSONBodyLimit
	}
	if contentLength > maxBytes {
		return nil, ErrResponseTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrResponseTooLarge
	}
	return data, nil
}

// ReadErrorSnippet reads up to maxBytes (default 4 KiB) of an error body and strips
// NUL bytes and ASCII control characters to prevent log/HTML pollution.
func ReadErrorSnippet(r io.Reader, maxBytes int64) string {
	if r == nil {
		return ""
	}
	if maxBytes <= 0 {
		maxBytes = DefaultErrorBodyLimit
	}
	raw, _ := io.ReadAll(io.LimitReader(r, maxBytes))
	if len(raw) == 0 {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range string(raw) {
		if r == 0 || (r < 0x20 && r != '\n' && r != '\r' && r != '\t') || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}
