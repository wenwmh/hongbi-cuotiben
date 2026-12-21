package config

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf16"
)

// ResolveBrand computes BrandConfig with exact Node APP_BRAND_* precedence and legacy BRAND_* fallback.
func ResolveBrand(getRaw func(keys ...string) string) BrandConfig {
	return BrandConfig{
		Name:     readBrandField(getRaw("APP_BRAND_NAME", "BRAND_NAME"), DefaultBrandConfig.Name, 64),
		Mark:     readBrandField(getRaw("APP_BRAND_MARK", "BRAND_SEAL"), DefaultBrandConfig.Mark, 8),
		Slogan:   readBrandField(getRaw("APP_BRAND_SLOGAN", "BRAND_SLOGAN"), DefaultBrandConfig.Slogan, 120),
		Subtitle: readBrandField(getRaw("APP_BRAND_SUBTITLE", "BRAND_SUBTITLE"), DefaultBrandConfig.Subtitle, 160),
	}
}

func readBrandField(raw, fallback string, maxUTF16 int) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, "\x00", ""))
	if cleaned == "" {
		return fallback
	}
	var b strings.Builder
	units := 0
	for _, r := range cleaned {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		if units+rl > maxUTF16 {
			break
		}
		b.WriteRune(r)
		units += rl
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return fallback
	}
	return out
}

func resolveDatabaseURL(lookup LookupFunc) (string, error) {
	if raw, ok := lookup("DATABASE_URL"); ok && strings.TrimSpace(raw) != "" {
		return strings.TrimSpace(raw), nil
	}
	host, _ := lookup("PGHOST")
	user, _ := lookup("PGUSER")
	dbName, _ := lookup("PGDATABASE")
	host = strings.TrimSpace(host)
	user = strings.TrimSpace(user)
	dbName = strings.TrimSpace(dbName)
	if host == "" || user == "" || dbName == "" {
		return "", errors.New("set DATABASE_URL or PGHOST/PGUSER/PGDATABASE")
	}
	port, _ := lookup("PGPORT")
	port = strings.TrimSpace(port)
	if port == "" {
		port = "5432"
	}
	pass, _ := lookup("PGPASSWORD")
	u := &url.URL{
		Scheme: "postgres",
		Host:   host + ":" + port,
		Path:   "/" + dbName,
	}
	if pass != "" {
		u.User = url.UserPassword(user, pass)
	} else {
		u.User = url.User(user)
	}
	return u.String(), nil
}

func parseBoolDefault(lookup LookupFunc, key string, fallback bool) bool {
	raw, ok := lookup(key)
	if !ok || strings.TrimSpace(raw) == "" {
		return fallback
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func parseIntDefault(lookup LookupFunc, key string, fallback, minVal, maxVal int) int {
	raw, ok := lookup(key)
	if !ok || strings.TrimSpace(raw) == "" {
		return fallback
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < minVal || n > maxVal {
		return fallback
	}
	return n
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
