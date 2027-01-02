package db

import (
	"testing"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMigration0035StudentPrefsDefaultRecheckModeCleanupPG(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := runMigrationsUpTo(ctx, pool, "0034_wave4_remediation"); err != nil {
		t.Fatal(err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, username, display_name, role, password_hash, prefs, created_at)
		VALUES
		  ('s-0035', 'stu_0035', '学生甲', 'student', 'fixture', '{"locale":"zh-CN","defaultRecheckMode":"off"}'::jsonb, now()),
		  ('t-0035', 'tch_0035', '教师乙', 'teacher', 'fixture', '{"locale":"zh-CN","defaultRecheckMode":"off"}'::jsonb, now())`); err != nil {
		t.Fatalf("seed users: %v", err)
	}

	applied, err := runMigrationsUpTo(ctx, pool, "0035_wave5_remediation")
	if err != nil {
		t.Fatalf("runMigrationsUpTo 0035: %v", err)
	}
	if len(applied) == 0 || applied[len(applied)-1] != "0035_wave5_remediation" {
		t.Fatalf("expected 0035_wave5_remediation applied, got %v", applied)
	}

	var stuMode, stuLocale, tchMode string
	if err := pool.QueryRow(ctx,
		`SELECT coalesce(prefs->>'defaultRecheckMode', ''), coalesce(prefs->>'locale', '') FROM users WHERE id = 's-0035'`,
	).Scan(&stuMode, &stuLocale); err != nil {
		t.Fatalf("query student prefs: %v", err)
	}
	if stuMode != "" || stuLocale != "zh-CN" {
		t.Fatalf("expected student defaultRecheckMode stripped while keeping locale, got mode=%q locale=%q", stuMode, stuLocale)
	}
	if err := pool.QueryRow(ctx,
		`SELECT coalesce(prefs->>'defaultRecheckMode', '') FROM users WHERE id = 't-0035'`,
	).Scan(&tchMode); err != nil {
		t.Fatalf("query teacher prefs: %v", err)
	}
	if tchMode != "off" {
		t.Fatalf("expected teacher explicit prefs untouched, got %q", tchMode)
	}
}
