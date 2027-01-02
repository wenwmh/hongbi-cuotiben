package db

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-ISSUE-218-ANOMALY-VER
func TestMigration0036GradingAnomaliesVersionBackfillPG(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()

	if _, err := runMigrationsUpTo(ctx, pool, "0035_wave5_remediation"); err != nil {
		t.Fatalf("runMigrationsUpTo 0035: %v", err)
	}

	// Confirm column does not exist yet on 0035 schema.
	var colCnt int
	if err := pool.QueryRow(ctx,
		`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'submissions' AND column_name = 'grading_anomalies_version'`,
	).Scan(&colCnt); err != nil || colCnt != 0 {
		t.Fatalf("expected grading_anomalies_version absent at 0035, got cnt=%d err=%v", colCnt, err)
	}

	// Seed legacy pre-0036 rows:
	// 1) sub-anom: active non-empty grading_anomalies
	// 2) sub-null: NULL grading_anomalies
	// 3) sub-empty: empty JSON array '[]'::jsonb grading_anomalies
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, username, display_name, role, password_hash, prefs, created_at)
		VALUES ('t-0036', 'tch_0036', '教师0036', 'teacher', 'fixture', '{}'::jsonb, now());
		INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, created_at)
		VALUES ('b-0036', 't-0036', '存量0036批次', '', '[]'::jsonb, '', now());
		INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES
		  ('sub-anom', 'b-0036', '存量异常卷', '[]'::jsonb, 1, 'done', '', 1, '[{"kind":"unknown_question_no","questionNo":"99","detail":"存量越界题号 99"}]'::jsonb, now(), now()),
		  ('sub-null', 'b-0036', '存量正常卷', '[]'::jsonb, 1, 'done', '', 0, NULL, now(), now()),
		  ('sub-empty', 'b-0036', '存量空数组卷', '[]'::jsonb, 1, 'done', '', 0, '[]'::jsonb, now(), now());
	`); err != nil {
		t.Fatalf("seed legacy 0035 submissions: %v", err)
	}

	applied, err := runMigrationsUpTo(ctx, pool, "0036_grading_anomalies_version")
	if err != nil {
		t.Fatalf("runMigrationsUpTo 0036: %v", err)
	}
	if len(applied) != 1 || applied[0] != "0036_grading_anomalies_version" {
		t.Fatalf("expected [0036_grading_anomalies_version], got %v", applied)
	}

	// 1. Active anomaly row MUST have lossless payload and a valid non-empty UUID version.
	var anomVer *string
	var anomRaw []byte
	if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version, grading_anomalies FROM submissions WHERE id = 'sub-anom'`).Scan(&anomVer, &anomRaw); err != nil {
		t.Fatalf("query sub-anom: %v", err)
	}
	if anomVer == nil || strings.TrimSpace(*anomVer) == "" {
		t.Fatalf("expected non-empty backfilled grading_anomalies_version for sub-anom, got %v", anomVer)
	}
	if _, err := uuid.Parse(*anomVer); err != nil {
		t.Fatalf("expected valid UUID grading_anomalies_version, got %q: %v", *anomVer, err)
	}
	if !strings.Contains(string(anomRaw), "存量越界题号 99") {
		t.Fatalf("legacy grading_anomalies payload altered during backfill: %s", string(anomRaw))
	}

	// 2. Normal (NULL and empty array) rows MUST keep grading_anomalies_version NULL.
	for _, id := range []string{"sub-null", "sub-empty"} {
		var ver *string
		if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id = $1`, id).Scan(&ver); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if ver != nil {
			t.Fatalf("expected NULL grading_anomalies_version for %s, got %q", id, *ver)
		}
	}

	// 3. Unrelated metadata update preserves backfilled version; re-applying 0036 SQL is idempotent.
	if _, err := pool.Exec(ctx, `UPDATE submissions SET label = '改名后存量异常卷' WHERE id = 'sub-anom'`); err != nil {
		t.Fatalf("metadata update: %v", err)
	}
	var afterMetaVer string
	if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id = 'sub-anom'`).Scan(&afterMetaVer); err != nil {
		t.Fatal(err)
	}
	if afterMetaVer != *anomVer {
		t.Fatalf("metadata update unexpectedly rotated backfilled version: got %q want %q", afterMetaVer, *anomVer)
	}
	if raw0036, err := embeddedMigrations.ReadFile("migrations/0036_grading_anomalies_version.sql"); err != nil {
		t.Fatal(err)
	} else if _, err := pool.Exec(ctx, string(raw0036)); err != nil {
		t.Fatalf("re-executing 0036 must be idempotent: %v", err)
	}
	var afterIdemVer string
	if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id = 'sub-anom'`).Scan(&afterIdemVer); err != nil {
		t.Fatal(err)
	}
	if afterIdemVer != *anomVer {
		t.Fatalf("re-executing 0036 rotated existing backfilled version: got %q want %q", afterIdemVer, *anomVer)
	}
}
