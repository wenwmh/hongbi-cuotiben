package httpx_test

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestAdminOverviewAndUsersDirtyAiMetaAndExactFloatParity(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()
	t0 := time.Date(2026, 4, 2, 8, 0, 0, 0, time.UTC)

	// Deliberately out-of-order creation times to assert ORDER BY u.id ASC parity (R2 P1-4).
	f.seedUser("u-03", "u_three", "student", "UserThreePass12345!", false, time.Date(2026, 4, 1, 7, 0, 0, 0, time.UTC))
	f.seedUser("u-01", "u_one_admin", "admin", "AdminOnePass12345!", false, time.Date(2026, 4, 3, 9, 0, 0, 0, time.UTC))
	f.seedUser("u-02", "u_two_teacher", "teacher", "TeacherTwoPass12345!", false, time.Date(2026, 4, 2, 8, 0, 0, 0, time.UTC))
	adminCookie := f.loginAs("u_one_admin", "AdminOnePass12345!")

	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, created_at) VALUES
		 ('b-1', 'u-01', 'B1', $1),
		 ('b-2', 'u-02', 'B2', $1),
		 ('b-3', 'u-03', 'B3', $1)`, t0,
	); err != nil {
		t.Fatalf("seed batches: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at) VALUES
		 ('s-1', 'b-1', 'S1', '[]'::jsonb, 'done', $1, $1),
		 ('s-2', 'b-2', 'S2', '[]'::jsonb, 'done', $1, $1),
		 ('s-3', 'b-3', 'S3', '[]'::jsonb, 'done', $1, $1)`, t0,
	); err != nil {
		t.Fatalf("seed submissions: %v", err)
	}

	// Seed adversarial/malformed ai_meta rows (R2 P0-2):
	// - 'null'::jsonb, scalar string, empty string numeric, "NaN", huge exponent 1e400
	// - extraCalls containing null, empty object {}, and two distinct objects WITHOUT callId (must NOT merge!)
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO question_results (id, submission_id, order_index, question_no, verdict, score, max_score, status, ai_meta, updated_at) VALUES
		 ('qr-null', 's-1', 0, '1', 'correct', 5, 5, 'ok', 'null'::jsonb, $1),
		 ('qr-str', 's-1', 1, '2', 'correct', 5, 5, 'ok', '{"inputTokens":"","outputTokens":{},"costUsd":"NaN"}'::jsonb, $1),
		 ('qr-huge', 's-1', 2, '3', 'correct', 5, 5, 'ok', '{"callId":"c-huge","inputTokens":1e25,"outputTokens":0,"costUsd":1e400}'::jsonb, $1),
		 ('qr-extra-nocallid', 's-2', 0, '1', 'correct', 5, 5, 'ok', '{"callId":"c-base","inputTokens":100,"outputTokens":50,"costUsd":0.1,"extraCalls":[null,"bad",{"inputTokens":10,"outputTokens":20,"costUsd":0.01},{"inputTokens":30,"outputTokens":40,"costUsd":0.02}]}'::jsonb, $1),
		 ('qr-u3', 's-3', 0, '1', 'correct', 5, 5, 'ok', '{"callId":"c-u3","inputTokens":7,"outputTokens":3,"costUsd":0.2}'::jsonb, $1)`,
		t0,
	); err != nil {
		t.Fatalf("seed dirty question_results: %v", err)
	}

	// Record runtime auxUsage for existing users (with extraCalls) AND for a deleted/nonexistent user.
	f.server.AuxUsage().RecordCalls(
		"u-02",
		httpx.AuxCall{CallID: "aux-main", InputTokens: 5, OutputTokens: 5, CostUsd: 0.3},
		httpx.AuxCall{CallID: "aux-ex-1", InputTokens: 2, OutputTokens: 3, CostUsd: 0.07},
		httpx.AuxCall{CallID: "aux-ex-1", InputTokens: 999, OutputTokens: 999, CostUsd: 99.0}, // duplicate ignored
	)
	f.server.AuxUsage().Record("u-deleted-ghost", "aux-ghost-1", 5000, 5000, 12.34)

	ovRec := f.do(http.MethodGet, "/admin/overview", nil, adminCookie, nil)
	if ovRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/overview crashed on dirty ai_meta: status=%d body=%s", ovRec.Code, ovRec.Body.String())
	}
	ov := decodeJSON[httpx.AdminOverviewResponse](t, ovRec)

	usersRec := f.do(http.MethodGet, "/admin/users", nil, adminCookie, nil)
	if usersRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/users crashed on dirty ai_meta: status=%d body=%s", usersRec.Code, usersRec.Body.String())
	}
	users := decodeJSON[[]httpx.AdminUserView](t, usersRec)

	// Verify ORDER BY u.id ASC: u-01, u-02, u-03.
	if len(users) != 3 || users[0].ID != "u-01" || users[1].ID != "u-02" || users[2].ID != "u-03" {
		t.Fatalf("expected users ordered by u.id ASC [u-01, u-02, u-03], got %+v", users)
	}

	// Verify u-02 did NOT merge the two callId-less extraCalls: 150 + 30 + 70 + (10 + 5 aux) = 265 tokens.
	if users[1].Stats.TotalTokens != 265 {
		t.Fatalf("u-02 expected 265 tokens (both callId-less extraCalls + aux extraCalls), got %d", users[1].Stats.TotalTokens)
	}

	// Verify deleted user's auxUsage (10000 tokens / 12.34 USD) is excluded AND overview == sum(users) bit-for-bit!
	var sumTokens int64
	var sumCost float64
	for _, u := range users {
		sumTokens += u.Stats.TotalTokens
		sumCost += u.Stats.EstimatedCostUsd
	}
	if ov.Usage.TotalTokens != sumTokens {
		t.Fatalf("overview tokens (%d) != sum(users) (%d)", ov.Usage.TotalTokens, sumTokens)
	}
	if math.Float64bits(ov.Usage.EstimatedCostUsd) != math.Float64bits(sumCost) {
		t.Fatalf("overview cost (%.17g) != sum(users) (%.17g) bit-for-bit", ov.Usage.EstimatedCostUsd, sumCost)
	}
}

func TestPatchPrefsNullJSONBNoPanicPreservesLargeIntAndChecksDisabled(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()
	f.seedUser("u-null-prefs", "null_prefs_user", "student", "NullPrefsPass12345!", false, time.Now().UTC().Truncate(time.Millisecond))
	cookie := f.loginAs("null_prefs_user", "NullPrefsPass12345!")

	// Force users.prefs = 'null'::jsonb in PostgreSQL (R2 P0-3).
	if _, err := f.pg.Pool.Exec(ctx, `UPDATE users SET prefs = 'null'::jsonb WHERE id = 'u-null-prefs'`); err != nil {
		t.Fatalf("set prefs null jsonb: %v", err)
	}

	// Clearing a key on 'null'::jsonb must return 200 and store '{}' (never 'null'::jsonb).
	clrRec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"providerId": nil}, cookie, nil)
	if clrRec.Code != http.StatusOK {
		t.Fatalf("PATCH /me/prefs on null jsonb panicked/failed: status=%d body=%s", clrRec.Code, clrRec.Body.String())
	}
	var rawAfterClear string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT prefs::text FROM users WHERE id = 'u-null-prefs'`).Scan(&rawAfterClear); err != nil {
		t.Fatalf("read prefs after clear: %v", err)
	}
	if rawAfterClear != "{}" {
		t.Fatalf("expected '{}' after patching null jsonb, got %q", rawAfterClear)
	}

	// Reset to 'null'::jsonb again and write a field -> must NOT panic with nil map assignment!
	if _, err := f.pg.Pool.Exec(ctx, `UPDATE users SET prefs = 'null'::jsonb WHERE id = 'u-null-prefs'`); err != nil {
		t.Fatalf("reset prefs null jsonb: %v", err)
	}
	setRec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"locale": "en-US"}, cookie, nil)
	if setRec.Code != http.StatusOK {
		t.Fatalf("PATCH /me/prefs locale on null jsonb failed: status=%d body=%s", setRec.Code, setRec.Body.String())
	}
	if u := decodeJSON[httpx.UserView](t, setRec); u.Prefs.Locale != "en-US" {
		t.Fatalf("expected locale en-US, got %+v", u.Prefs)
	}

	// Preserve 64-bit integer extension keys without float64 precision loss.
	if _, err := f.pg.Pool.Exec(ctx,
		`UPDATE users SET prefs = '{"locale":"zh-CN","bigExtId":9007199254740993}'::jsonb WHERE id = 'u-null-prefs'`,
	); err != nil {
		t.Fatalf("seed bigExtId prefs: %v", err)
	}
	if rec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"embeddingMode": "local"}, cookie, nil); rec.Code != http.StatusOK {
		t.Fatalf("PATCH /me/prefs with bigExtId failed: %d", rec.Code)
	}
	var savedJSON []byte
	if err := f.pg.Pool.QueryRow(ctx, `SELECT prefs FROM users WHERE id = 'u-null-prefs'`).Scan(&savedJSON); err != nil {
		t.Fatalf("read saved prefs: %v", err)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(savedJSON, &decoded); err != nil {
		t.Fatalf("unmarshal saved prefs: %v", err)
	}
	if string(decoded["bigExtId"]) != "9007199254740993" {
		t.Fatalf("64-bit integer lost precision in prefs roundtrip: got %s", string(decoded["bigExtId"]))
	}
}

func TestDualAdminConcurrentMutualDisableProtection(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	f.seedUser("u-adm-a", "admin_alpha", "admin", "AdminAlphaPass12345!", false, now)
	f.seedUser("u-adm-b", "admin_beta", "admin", "AdminBetaPass12345!", false, now)

	cookieA := f.loginAs("admin_alpha", "AdminAlphaPass12345!")
	cookieB := f.loginAs("admin_beta", "AdminBetaPass12345!")

	// Fire A disabling B and B disabling A concurrently (R2 P0-4).
	start := make(chan struct{})
	var wg sync.WaitGroup
	codes := make([]int, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		rec := f.do(http.MethodPatch, "/admin/users/u-adm-b", map[string]any{"disabled": true}, cookieA, nil)
		codes[0] = rec.Code
	}()
	go func() {
		defer wg.Done()
		<-start
		rec := f.do(http.MethodPatch, "/admin/users/u-adm-a", map[string]any{"disabled": true}, cookieB, nil)
		codes[1] = rec.Code
	}()
	close(start)
	wg.Wait()

	// Exactly one may succeed (200), the other MUST be rejected (401/403/409); zero 500s.
	succeeded := 0
	for _, code := range codes {
		if code == http.StatusOK {
			succeeded++
		} else if code != http.StatusUnauthorized && code != http.StatusForbidden && code != http.StatusConflict {
			t.Fatalf("unexpected concurrent mutual-disable status codes: %v", codes)
		}
	}
	if succeeded > 1 {
		t.Fatalf("both admins disabled each other! status codes=%v", codes)
	}

	var activeAdmins int64
	if err := f.pg.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = false`).Scan(&activeAdmins); err != nil {
		t.Fatalf("count active admins: %v", err)
	}
	if activeAdmins < 1 {
		t.Fatalf("site locked out with 0 active admins after concurrent mutual disable (codes=%v)", codes)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestAdminUpgradeStudentToTeacherUpgradesLegacyRecheckModeOff(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	f.seedUser("u-adm-up", "admin_up", "admin", "AdminUpPass12345!", false, now)
	f.seedUser("u-stu-up", "stu_up", "student", "StudentUpPass12345!", false, now)
	if _, err := f.pg.Pool.Exec(ctx,
		`UPDATE users SET prefs = '{"locale":"zh-CN","defaultRecheckMode":"off"}'::jsonb WHERE id = 'u-stu-up'`,
	); err != nil {
		t.Fatalf("seed legacy student prefs: %v", err)
	}

	adminCookie := f.loginAs("admin_up", "AdminUpPass12345!")
	rec := f.do(http.MethodPatch, "/admin/users/u-stu-up", map[string]any{"role": "teacher"}, adminCookie, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("upgrade student to teacher failed: %d %s", rec.Code, rec.Body.String())
	}
	var gotMode string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT coalesce(prefs->>'defaultRecheckMode', '') FROM users WHERE id = 'u-stu-up'`).Scan(&gotMode); err != nil {
		t.Fatalf("query upgraded prefs: %v", err)
	}
	if gotMode != "smart" {
		t.Fatalf("expected upgraded teacher defaultRecheckMode='smart', got %q (body=%s)", gotMode, rec.Body.String())
	}
}
