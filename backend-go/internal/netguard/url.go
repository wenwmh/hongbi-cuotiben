package netguard

import (
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const DefaultMaxURLUTF16 = 2048

func urlUTF16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

func isValidScheme(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if i == 0 {
			if !isAlpha {
				return false
			}
			continue
		}
		if !isAlpha && !isDigit && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	return true
}

func parseStrictPort(raw string) (uint16, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(raw, 10, 32)
	if err != nil || n < 1 || n > 65535 {
		return 0, false
	}
	return uint16(n), true
}

// ValidateURLSyntax enforces WHATWG URL compatibility for dual-stack PostgreSQL sharing with Node.js:
// max UTF-16 length (default 2048), no control chars/backslashes/whitespace in authority,
// no Go net/url bracket-prefix truncation (e.g. evil.com[2606:...]), valid IPv6 literal,
// and strict explicit port bounds (1..65535, rejecting :0, :99999, and trailing host:).
func ValidateURLSyntax(raw string, maxUTF16 int) (*url.URL, uint16, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, 0, invalidURLError()
	}
	if maxUTF16 <= 0 {
		maxUTF16 = DefaultMaxURLUTF16
	}
	n, ok := urlUTF16Len(trimmed)
	if !ok || n > maxUTF16 {
		return nil, 0, invalidURLError()
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return nil, 0, invalidURLError()
		}
	}

	schemeEnd := strings.Index(trimmed, "://")
	if schemeEnd <= 0 || !isValidScheme(trimmed[:schemeEnd]) {
		return nil, 0, invalidURLError()
	}
	scheme := strings.ToLower(trimmed[:schemeEnd])

	rest := trimmed[schemeEnd+3:]
	authEnd := strings.IndexAny(rest, "/?#")
	rawAuth := rest
	if authEnd >= 0 {
		rawAuth = rest[:authEnd]
	}
	if rawAuth == "" || strings.ContainsAny(rawAuth, "\\ \t\r\n") {
		return nil, 0, invalidURLError()
	}

	hostPort := rawAuth
	if at := strings.LastIndexByte(rawAuth, '@'); at >= 0 {
		hostPort = rawAuth[at+1:]
	}
	if hostPort == "" {
		return nil, 0, invalidURLError()
	}

	var explicitPort uint16
	hasExplicitPort := false

	if strings.ContainsAny(hostPort, "[]") {
		if hostPort[0] != '[' {
			return nil, 0, invalidURLError()
		}
		closeIdx := strings.IndexByte(hostPort, ']')
		if closeIdx <= 1 {
			return nil, 0, invalidURLError()
		}
		lit := hostPort[1:closeIdx]
		if strings.ContainsAny(lit, "[]") {
			return nil, 0, invalidURLError()
		}
		addr, err := netip.ParseAddr(lit)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return nil, 0, invalidURLError()
		}
		after := hostPort[closeIdx+1:]
		if after != "" {
			if after[0] != ':' {
				return nil, 0, invalidURLError()
			}
			p, ok := parseStrictPort(after[1:])
			if !ok {
				return nil, 0, invalidURLError()
			}
			explicitPort = p
			hasExplicitPort = true
		}
	} else {
		colonCount := strings.Count(hostPort, ":")
		if colonCount > 1 {
			return nil, 0, invalidURLError()
		}
		if colonCount == 1 {
			colonIdx := strings.IndexByte(hostPort, ':')
			if colonIdx <= 0 {
				return nil, 0, invalidURLError()
			}
			p, ok := parseStrictPort(hostPort[colonIdx+1:])
			if !ok {
				return nil, 0, invalidURLError()
			}
			explicitPort = p
			hasExplicitPort = true
		}
	}

	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" || strings.TrimSuffix(u.Hostname(), ".") == "" {
		return nil, 0, invalidURLError()
	}

	effPort := explicitPort
	if !hasExplicitPort {
		switch scheme {
		case "http":
			effPort = 80
		case "https":
			effPort = 443
		}
	}
	return u, effPort, nil
}

func invalidURLError() error {
	return &ProviderURLError{
		Message: "无效的模型地址：请填写合法的 http(s):// 服务地址",
		Cause:   ErrInvalidURL,
	}
}

// CanonicalOrigin returns the normalized "scheme://host[:port]" matching WHATWG URL.origin,
// including RFC 5952 IPv6 canonical compression and integer port normalization.
func CanonicalOrigin(u *url.URL) string {
	if u == nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if addr, err := netip.ParseAddr(host); err == nil && addr.Is6() {
		host = "[" + addr.String() + "]"
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}

	port := ""
	if rawPort := u.Port(); rawPort != "" {
		if p, ok := parseStrictPort(rawPort); ok {
			if !((scheme == "http" && p == 80) || (scheme == "https" && p == 443)) {
				port = strconv.Itoa(int(p))
			}
		} else {
			port = rawPort
		}
	}
	if port != "" {
		return scheme + "://" + host + ":" + port
	}
	return scheme + "://" + host
}

func effectiveURLPort(u *url.URL) (uint16, bool) {
	if u == nil {
		return 0, false
	}
	if rawPort := u.Port(); rawPort != "" {
		return parseStrictPort(rawPort)
	}
	switch strings.ToLower(u.Scheme) {
	case "http":
		return 80, true
	case "https":
		return 443, true
	default:
		return 0, false
	}
}

func normalizeBlockedOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if u, err := url.Parse(trimmed); err == nil && u.Scheme != "" && u.Host != "" {
		return CanonicalOrigin(u)
	}
	return strings.ToLower(trimmed)
}

func checkBlockedPortAndOrigin(u *url.URL, port uint16, opts Options) error {
	for _, bp := range opts.BlockedPorts {
		if bp != 0 && port == bp {
			return &ProviderURLError{
				Message: "禁止访问内部基础设施端口或服务地址",
				Cause:   ErrRestrictedAddress,
			}
		}
	}
	if len(opts.BlockedOrigins) > 0 && u != nil {
		origin := CanonicalOrigin(u)
		for _, rawBlocked := range opts.BlockedOrigins {
			if b := normalizeBlockedOrigin(rawBlocked); b != "" && origin == b {
				return &ProviderURLError{
					Message: "禁止访问内部基础设施端口或服务地址",
					Cause:   ErrRestrictedAddress,
				}
			}
		}
	}
	return nil
}

func checkBlockedDialPort(portStr string, opts Options) error {
	p, ok := parseStrictPort(portStr)
	if !ok {
		return invalidURLError()
	}
	for _, bp := range opts.BlockedPorts {
		if bp != 0 && p == bp {
			return &ProviderURLError{
				Message: "禁止访问内部基础设施端口或服务地址",
				Cause:   ErrRestrictedAddress,
			}
		}
	}
	return nil
}
