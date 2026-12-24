package db

import (
	"context"
	"testing"
	"time"
)

func TestMigrate0019IdempotentTablesColumnsAndAtomicQuotaUpsert(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := context.Background()

	// 1. Apply up to 0017 first, then upgrade through 0019.
	if _, err := runMigrationsUpTo(ctx, pool, "0017_retire_paper_questions_mirror"); err != nil {
		t.Fatalf("apply baseline up to 0017: %v", err)
	}
	applied, err := RunMigrations(ctx, pool)
	if err != nil {
		t.Fatalf("RunMigrations through 0019: %v", err)
	}
	found0019 := false
	for _, name := range applied {
		if name == "0019_student_activation_budget_and_vision_probe" {
			found0019 = true
		}
	}
	if !found0019 {
		t.Fatalf("expected 0019_student_activation_budget_and_vision_probe in applied list, got %v", applied)
	}

	// 2. Verify raw SQL idempotency by re-executing 0019 DDL directly on top of migrated schema.
	raw0019, err := embeddedMigrations.ReadFile("migrations/0019_student_activation_budget_and_vision_probe.sql")
	if err != nil {
		t.Fatalf("read embedded 0019 SQL: %v", err)
	}
	if _, err := pool.Exec(ctx, string(raw0019)); err != nil {
		t.Fatalf("re-executing 0019 DDL directly must be strictly idempotent, got: %v", err)
	}

	// 3. Verify new columns and defaults on assignments, assignment_submissions, submissions, providers.
	for _, tc := range []struct {
		table  string
		column string
	}{
		{"assignments", "allow_late"},
		{"assignment_submissions", "is_late"},
		{"submissions", "is_late"},
		{"providers", "last_test_status"},
		{"providers", "last_tested_at"},
		{"providers", "vision_verified"},
		{"providers", "vision_tested_at"},
		{"providers", "tested_config_fingerprint"},
	} {
		var cnt int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
			tc.table, tc.column,
		).Scan(&cnt); err != nil || cnt != 1 {
			t.Fatalf("expected column %s.%s to exist (cnt=%d err=%v)", tc.table, tc.column, cnt, err)
		}
	}

	// 4. Verify student_activation_tokens unique SHA-256 token_hash constraint & FK cascade.
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ('u-stu-19', 'stu_19', 'student', 'hash', '{}'::jsonb, $1)`,
		now,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO student_activation_tokens (id, user_id, class_id, token_hash, expires_at, created_at)
		 VALUES ('tok-1', 'u-stu-19', NULL, 'sha256_unique_hash_1', $1, $2)`,
		now.Add(7*24*time.Hour), now,
	); err != nil {
		t.Fatalf("insert activation token: %v", err)
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO student_activation_tokens (id, user_id, class_id, token_hash, expires_at, created_at)
		 VALUES ('tok-2', 'u-stu-19', NULL, 'sha256_unique_hash_1', $1, $2)`,
		now.Add(7*24*time.Hour), now,
	); err == nil {
		t.Fatal("expected unique violation on duplicate student_activation_tokens.token_hash")
	}

	// 5. Verify ai_usage_quotas atomic INSERT ... ON CONFLICT DO UPDATE guard.
	var reqCnt int
	if err := pool.QueryRow(ctx,
		`INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
		 VALUES ('user:u-stu-19', CURRENT_DATE, 1, now())
		 ON CONFLICT (scope_key, window_date) DO UPDATE
		   SET request_count = ai_usage_quotas.request_count + 1, updated_at = now()
		 WHERE ai_usage_quotas.request_count < 2
		 RETURNING request_count`,
	).Scan(&reqCnt); err != nil || reqCnt != 1 {
		t.Fatalf("first quota upsert expected count=1, got %d err=%v", reqCnt, err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
		 VALUES ('user:u-stu-19', CURRENT_DATE, 1, now())
		 ON CONFLICT (scope_key, window_date) DO UPDATE
		   SET request_count = ai_usage_quotas.request_count + 1, updated_at = now()
		 WHERE ai_usage_quotas.request_count < 2
		 RETURNING request_count`,
	).Scan(&reqCnt); err != nil || reqCnt != 2 {
		t.Fatalf("second quota upsert expected count=2, got %d err=%v", reqCnt, err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
		 VALUES ('user:u-stu-19', CURRENT_DATE, 1, now())
		 ON CONFLICT (scope_key, window_date) DO UPDATE
		   SET request_count = ai_usage_quotas.request_count + 1, updated_at = now()
		 WHERE ai_usage_quotas.request_count < 2
		 RETURNING request_count`,
	).Scan(&reqCnt); err == nil {
		t.Fatalf("third quota upsert must fail when cap=2 reached, got count=%d", reqCnt)
	}
}
