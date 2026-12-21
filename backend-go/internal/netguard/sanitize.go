package netguard

import (
	"net/url"
	"regexp"
	"strings"
)

const maxDiagnosticDetailRunes = 4000

var (
	reURLUserInfo   = regexp.MustCompile(`(?i)(https?://)[^/\s@]+@`)
	reQuerySecret   = regexp.MustCompile(`(?i)([?&](?:key|api_key|apikey|token|access_token|auth|secret|signature|sig|x-api-key|x-goog-api-key)=)[^&\s"'#]+`)
	reJSONSecret    = regexp.MustCompile(`(?i)("(?:api[_-]?key|authorization|x-api-key|x-goog-api-key|access[_-]?token|token|secret|password)"\s*:\s*")[^"]+(")`)
	reBearerBasic   = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*`)
	reHeaderSecret  = regexp.MustCompile(`(?i)(\b(?:authorization|x-api-key|x-goog-api-key|api[-_]?key|access[-_]?token)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;'"` + "`" + `&#}\]]+`)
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
		if len(trimmedKey) >= 6 {
			half := len(trimmedKey) / 2
			if half < 4 {
				half = 4
			}
			text = strings.ReplaceAll(text, trimmedKey[:half], "[REDACTED]")
			text = strings.ReplaceAll(text, trimmedKey[len(trimmedKey)-half:], "[REDACTED]")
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
