package httpx

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestM3ABridge_RecordStudentAuxUsageDirectContractPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 1, 16, 0, 0, 0, time.UTC)

	srv, err := NewServer(ServerDeps{
		Config: &config.Config{
			PublicOrigin:  "https://hongbi.example.edu",
			Brand:         config.DefaultBrandConfig,
			StorageDriver: "local",
			Port:          8092,
		},
		Pool:                   pg.Pool,
		NowFunc:                func() time.Time { return now },
		SkipGlobalRouteModules: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := pg.Pool.Exec(ctx, `
		INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES
		('t-dir', 'teacher_dir', 'teacher', 'h', 1, false, '{}'::jsonb, $1),
		('s-dir', 'student_dir', 'student', 'h', 1, false, '{}'::jsonb, $1)
	`, now); err != nil {
		t.Fatal(err)
	}

	b := newM3ABridge(srv)
	// 1. Borrowed teacher private channel: event billed to teacher, quota deducted from student.
	b.RecordStudentAuxUsage("s-dir", "t-dir", agent.AIMeta{
		CallID: "direct-call-1", Model: "teacher-priv", InputTokens: 90, OutputTokens: 30, CostUsd: 0.015,
	})
	// 2. Empty billingOwnerID falls back to studentID for both event and quota.
	b.RecordStudentAuxUsage("s-dir", "   ", agent.AIMeta{
		CallID: "direct-call-2", Model: "shared-m", InputTokens: 40, OutputTokens: 10, CostUsd: 0.005,
	})

	var tEv, sEv int
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = 't-dir' AND stage = 'student'`).Scan(&tEv)
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = 's-dir' AND stage = 'student'`).Scan(&sEv)
	if tEv != 1 || sEv != 1 {
		t.Fatalf("expected 1 event on t-dir and 1 on s-dir, got t=%d s=%d", tEv, sEv)
	}

	var totTok int64
	var estCost float64
	if err := pg.Pool.QueryRow(ctx, `
		SELECT total_tokens, estimated_cost_usd
		FROM ai_usage_quotas WHERE scope_key = 'user:s-dir' AND window_date = $1::date
	`, now.Format("2006-01-02")).Scan(&totTok, &estCost); err != nil {
		t.Fatal(err)
	}
	if totTok != 170 || math.Abs(estCost-0.02) > 1e-9 {
		t.Fatalf("expected user:s-dir quota tokens=170 cost=0.02, got tokens=%d cost=%f", totTok, estCost)
	}
}
