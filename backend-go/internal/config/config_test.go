package config

import (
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
		"S3_BUCKET":           "hongbi-bucket",
	}
	cfg, err := LoadFrom(mapLookup(env))
	if err != nil {
		t.Fatalf("LoadFrom failed: %v", err)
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
