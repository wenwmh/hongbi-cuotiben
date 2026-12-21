package config

import (
	"net/netip"
	"testing"
)

func mapLookup(m map[string]string) LookupFunc {
	return func(k string) (string, bool) {
		v, ok := m[k]
		return v, ok
	}
}

func TestLoadFromProductionPGVarsAndDefaults(t *testing.T) {
	env := map[string]string{
		"PGHOST":             "postgres",
		"PGPORT":             "5432",
		"PGUSER":             "hongbi",
		"PGPASSWORD":         "p@ss:w/ord#1",
		"PGDATABASE":         "hongbi",
		"KEY_ENCRYPTION_KEY": "abababababababababababababababababababababababababababababababab",
		"PUBLIC_ORIGIN":      "https://Wzxuejian.COM:443/ignored",
		"TRUST_PROXY":        "172.30.0.0/24, 127.0.0.1",
		"STORAGE_ROOT":       "/app/data",
	}
	cfg, err := LoadFrom(mapLookup(env))
	if err != nil {
		t.Fatalf("LoadFrom failed: %v", err)
	}
	if cfg.Port != 8083 {
		t.Fatalf("expected default port 8083, got %d", cfg.Port)
	}
	if cfg.PublicOrigin != "https://wzxuejian.com" {
		t.Fatalf("unexpected public origin: %q", cfg.PublicOrigin)
	}
	if !cfg.CookieSecure {
		t.Fatal("expected CookieSecure=true by default")
	}
	if len(cfg.TrustProxy) != 2 {
		t.Fatalf("expected 2 trust proxy prefixes, got %d", len(cfg.TrustProxy))
	}
	if cfg.LocalStorageDir != "/app/data" || cfg.StorageDriver != "local" {
		t.Fatalf("unexpected storage config: driver=%s dir=%s", cfg.StorageDriver, cfg.LocalStorageDir)
	}
	if cfg.Brand != DefaultBrandConfig {
		t.Fatalf("expected default brand config, got %+v", cfg.Brand)
	}
	if cfg.PGStatementTimeoutMs != 30000 || cfg.PGLockTimeoutMs != 5000 || cfg.PGIdleInTxTimeoutMs != 15000 {
		t.Fatalf("unexpected pg timeouts: %+v", cfg)
	}
}

func TestLoadFromGoSpecificAndBrandFallback(t *testing.T) {
	env := map[string]string{
		"DATABASE_URL":        "postgres://u:p@127.0.0.1:5432/db",
		"KEY_ENCRYPTION_KEY":  "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
		"GO_PORT":             "9099",
		"PORT":                "8082",
		"COOKIE_SECURE":       "false",
		"BRAND_NAME":          "星辰教研",
		"BRAND_SEAL":          "星辰一二三四五六七八九",
		"BRAND_SLOGAN":        " \x00 ",
		"APP_BRAND_SUBTITLE":  "数学与物理智能空间",
		"ALLOW_REGISTRATION":  "false",
		"TEACHER_INVITE_CODE": "INVITE-2026",
		"PY_TOOLS_UDS":        "unix:///run/py-tools/py.sock",
		"HONGBI_WORK_DIR":     "/var/lib/hongbi-work",
		"S3_BUCKET":           "hongbi-bucket",
	}
	cfg, err := LoadFrom(mapLookup(env))
	if err != nil {
		t.Fatalf("LoadFrom failed: %v", err)
	}
	if cfg.WorkDir != "/var/lib/hongbi-work" {
		t.Fatalf("expected WorkDir=/var/lib/hongbi-work, got %q", cfg.WorkDir)
	}
	if cfg.Port != 9099 {
		t.Fatalf("GO_PORT must take precedence over PORT, got %d", cfg.Port)
	}
	if cfg.CookieSecure {
		t.Fatal("expected CookieSecure=false")
	}
	if cfg.Brand.Name != "星辰教研" || cfg.Brand.Mark != "星辰一二三四五六" ||
		cfg.Brand.Slogan != DefaultBrandConfig.Slogan || cfg.Brand.Subtitle != "数学与物理智能空间" {
		t.Fatalf("unexpected brand resolution: %+v", cfg.Brand)
	}
	if cfg.AllowRegistration {
		t.Fatal("expected AllowRegistration=false")
	}
	if cfg.TeacherInviteCode != "INVITE-2026" {
		t.Fatalf("unexpected invite code: %q", cfg.TeacherInviteCode)
	}
	if cfg.StorageDriver != "s3" || cfg.S3Bucket != "hongbi-bucket" {
		t.Fatalf("expected inferred s3 driver, got %s / %s", cfg.StorageDriver, cfg.S3Bucket)
	}
}

func TestParseTrustProxyRejectsInvalid(t *testing.T) {
	for _, bad := range []string{"true", "127.0.0.1/0", "127.0.0.1/33", "not-an-ip", "10.0.0.1,"} {
		if _, err := ParseTrustProxy(bad); err == nil {
			t.Fatalf("expected error for TRUST_PROXY=%q", bad)
		}
	}
	for _, off := range []string{"", "false", "0"} {
		pfx, err := ParseTrustProxy(off)
		if err != nil || len(pfx) != 0 {
			t.Fatalf("expected disabled trust proxy for %q, got %v err=%v", off, pfx, err)
		}
	}
}

func TestNormalizePublicOriginIPv6AndCookieSecureParity(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"https://[::1]:443", "https://[::1]"},
		{"http://[2001:DB8::1]:80/path", "http://[2001:db8::1]"},
		{"https://[::1]:8443", "https://[::1]:8443"},
		{"http://Example.COM:80", "http://example.com"},
		{"https://Example.COM:443", "https://example.com"},
	}
	for _, tc := range cases {
		got, err := NormalizePublicOrigin(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("NormalizePublicOrigin(%q) = %q, err=%v; want %q", tc.in, got, err, tc.want)
		}
	}
	for _, bad := range []string{"http://:80", "https://:443", "ftp://example.com"} {
		if got, err := NormalizePublicOrigin(bad); err == nil {
			t.Fatalf("NormalizePublicOrigin(%q) expected error, got %q", bad, got)
		}
	}

	// COOKIE_SECURE aligns strictly with Node process.env.COOKIE_SECURE !== 'false'.
	baseEnv := map[string]string{
		"DATABASE_URL":       "postgres://u:p@127.0.0.1:5432/db",
		"KEY_ENCRYPTION_KEY": "abababababababababababababababababababababababababababababababab",
		"COOKIE_SECURE":      "FALSE",
		"PG_MAX_CONNS":       "1",
	}
	cfg, err := LoadFrom(mapLookup(baseEnv))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if !cfg.CookieSecure {
		t.Fatal("COOKIE_SECURE=FALSE must stay true to match Node strict raw !== 'false'")
	}
	if cfg.PGMaxConns < 4 {
		t.Fatalf("PG_MAX_CONNS lower bound must be >= 4, got %d", cfg.PGMaxConns)
	}

	// ParseTrustProxy unmaps IPv4-mapped IPv6 addresses and CIDRs.
	pfxs, err := ParseTrustProxy("::ffff:172.30.0.1, ::ffff:10.0.0.0/120")
	if err != nil || len(pfxs) != 2 {
		t.Fatalf("ParseTrustProxy IPv4-mapped IPv6 failed: %v err=%v", pfxs, err)
	}
	if !pfxs[0].Contains(netip.MustParseAddr("172.30.0.1")) {
		t.Fatalf("expected unmapped 172.30.0.1 match in %v", pfxs[0])
	}
	if !pfxs[1].Contains(netip.MustParseAddr("10.0.0.42")) {
		t.Fatalf("expected unmapped 10.0.0.42 match in %v", pfxs[1])
	}
}
