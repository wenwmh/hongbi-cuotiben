package grader

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-ISSUE-218-ANOMALY-VER
func TestPersistSubmissionAnomaliesVersionRotationPG(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC()

	teacherID := uuid.NewString()
	batchID := uuid.NewString()
	subID := uuid.NewString()

	if _, err := pg.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, 'teacher', 'hash', 1, false, '{}'::jsonb, $3)`,
		teacherID, "t_anom_ver_"+teacherID[:8], now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, created_at)
		 VALUES ($1, $2, '版本轮转批次', '', '[]'::jsonb, '', $3)`,
		batchID, teacherID, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx,
		`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, created_at, updated_at)
		 VALUES ($1, $2, '测试卷', '[]'::jsonb, 1, 'done', '', $3, $3)`,
		subID, batchID, now,
	); err != nil {
		t.Fatal(err)
	}

	persist := func(anomalies []GradingAnomaly) *string {
		t.Helper()
		tx, err := pg.Pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := persistSubmissionAnomaliesTx(ctx, tx, subID, anomalies); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		var ver *string
		if err := pg.Pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id=$1`, subID).Scan(&ver); err != nil {
			t.Fatal(err)
		}
		return ver
	}

	anomA := []GradingAnomaly{{Kind: "unknown_question_no", QuestionNo: "99", Detail: "越界 A"}}
	anomB := []GradingAnomaly{{Kind: "duplicate_question_no", QuestionNo: "1", Detail: "重号 B"}}

	// A -> B -> A -> A within sub-millisecond succession MUST mint 4 strictly distinct non-empty versions.
	vA1 := persist(anomA)
	vB := persist(anomB)
	vA2 := persist(anomA)
	vA3 := persist(anomA)
	seen := map[string]bool{}
	for idx, ptr := range []*string{vA1, vB, vA2, vA3} {
		if ptr == nil || *ptr == "" {
			t.Fatalf("step %d: expected non-empty grading_anomalies_version", idx)
		}
		if seen[*ptr] {
			t.Fatalf("step %d: duplicate version %q across re-persistence (A->B->A->A)", idx, *ptr)
		}
		seen[*ptr] = true
	}

	// Clearing anomalies MUST reset version to NULL.
	if vCleared := persist(nil); vCleared != nil {
		t.Fatalf("expected NULL version after clearing anomalies, got %q", *vCleared)
	}
}
