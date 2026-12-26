package httpx_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestPatchPrefsValidationAndTOCTOUSerialization(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()

	f.seedUser("u-t1", "teacher_pref1", "teacher", "TeacherPref12345!", false, time.Now().UTC())
	f.seedUser("u-t2", "teacher_pref2", "teacher", "TeacherPref12345!", false, time.Now().UTC())
	cookie1 := f.loginAs("teacher_pref1", "TeacherPref12345!")

	encOwn, _ := f.box.Seal("sk-own", "prov-own")
	encOther, _ := f.box.Seal("sk-other", "prov-other")
	encShared, _ := f.box.Seal("sk-shared", "prov-shared")
	for _, stmt := range []struct {
		id, owner, key string
		shared         bool
	}{
		{"prov-own", "u-t1", encOwn, false},
		{"prov-other", "u-t2", encOther, false},
		{"prov-shared", "u-t2", encShared, true},
	} {
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, created_at)
			 VALUES ($1, $2, 'P', 'openai-completions', 'https://api.example/v1', 'gpt-5', 'off', $3, $4, now())`,
			stmt.id, stmt.owner, stmt.key, stmt.shared,
		); err != nil {
			t.Fatalf("seed provider %s: %v", stmt.id, err)
		}
	}

	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO prompt_templates (id, owner_id, scope, name, body, created_at, updated_at) VALUES
		 ('tpl-grade-1', 'u-t1', 'grade', 'T1', 'Body1', now(), now()),
		 ('tpl-ext-1', 'u-t1', 'extract_paper', 'T2', 'Body2', now(), now()),
		 ('tpl-other', 'u-t2', 'grade', 'T3', 'Body3', now(), now())`,
	); err != nil {
		t.Fatalf("seed templates: %v", err)
	}

	// Missing or unauthorized provider -> 409 "没有可用的 AI 引擎"
	if rec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"providerId": "missing-id"}, cookie1, nil); rec.Code != http.StatusConflict {
		t.Fatalf("missing provider expected 409, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"providerId": "prov-other"}, cookie1, nil); rec.Code != http.StatusConflict {
		t.Fatalf("other user private provider expected 409, got %d", rec.Code)
	}

	// Prompt template scope mismatch -> 400; other user's template -> 403
	if rec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"defaultGradePromptId": "tpl-ext-1"}, cookie1, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("wrong prompt scope expected 400, got %d", rec.Code)
	}
	if rec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"defaultGradePromptId": "tpl-other"}, cookie1, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("other user's prompt expected 403, got %d", rec.Code)
	}

	// Valid full prefs update (own + shared providers + builtin & custom prompts)
	okRec := f.do(http.MethodPatch, "/me/prefs", map[string]any{
		"providerId":              "prov-own",
		"recheckProviderId":       "prov-shared",
		"defaultGradePromptId":    "builtin-grade-homework",
		"defaultExtractPromptId":  "tpl-ext-1",
		"defaultHighRes":          true,
		"defaultSolveBeforeGrade": true,
		"defaultRecheckMode":      "smart",
		"embeddingMode":           "local",
	}, cookie1, nil)
	if okRec.Code != http.StatusOK {
		t.Fatalf("valid PATCH /me/prefs failed: %d %s", okRec.Code, okRec.Body.String())
	}
	uView := decodeJSON[httpx.UserView](t, okRec)
	if uView.Prefs.ProviderID != "prov-own" || uView.Prefs.RecheckProviderID != "prov-shared" ||
		!uView.Prefs.DefaultHighRes || uView.Prefs.DefaultRecheckMode != "smart" {
		t.Fatalf("unexpected updated prefs: %+v", uView.Prefs)
	}

	// Clearing nullable field with null removes key from JSON
	clrRec := f.do(http.MethodPatch, "/me/prefs", map[string]any{"providerId": nil}, cookie1, nil)
	if clrRec.Code != http.StatusOK {
		t.Fatalf("clear providerId failed: %d", clrRec.Code)
	}
	if strings.Contains(clrRec.Body.String(), `"providerId"`) {
		t.Fatalf("providerId should be omitted after null clear: %s", clrRec.Body.String())
	}

	// Track 2 P1-10 TOCTOU concurrency test: concurrent PATCH /me/prefs vs DELETE provider tx
	// locking providers -> users must NEVER leave a dangling providerId in users.prefs!
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = f.do(http.MethodPatch, "/me/prefs", map[string]any{"providerId": "prov-own"}, cookie1, nil)
	}()
	go func() {
		defer wg.Done()
		tx, err := f.pg.Pool.Begin(ctx)
		if err != nil {
			return
		}
		defer func() { _ = tx.Rollback(ctx) }()
		var id string
		if err := tx.QueryRow(ctx, `SELECT id FROM providers WHERE id = 'prov-own' FOR UPDATE`).Scan(&id); err != nil {
			return
		}
		_, _ = tx.Exec(ctx, `UPDATE users SET prefs = prefs - 'providerId' WHERE id = 'u-t1'`)
		_, _ = tx.Exec(ctx, `DELETE FROM providers WHERE id = 'prov-own'`)
		_ = tx.Commit(ctx)
	}()
	wg.Wait()

	var storedPrefs []byte
	if err := f.pg.Pool.QueryRow(ctx, `SELECT prefs FROM users WHERE id = 'u-t1'`).Scan(&storedPrefs); err != nil {
		t.Fatalf("read prefs after concurrent race: %v", err)
	}
	if httpx.ParseUserPrefs(storedPrefs).ProviderID == "prov-own" {
		t.Fatalf("TOCTOU race left dangling deleted providerId in users.prefs: %s", string(storedPrefs))
	}
}

func nodeSessionID(t *testing.T, nodeBin, token string) string {
	t.Helper()
	const verifyScript = `
const crypto = require('node:crypto');
const tok = process.argv[1];
process.stdout.write(JSON.stringify({ valid: /^[\w-]{43}$/.test(tok), sid: crypto.createHash('sha256').update(tok).digest('hex') }));
`
	// A base64url token can start with '-'. Node may echo it to stderr on option errors.
	out, err := exec.Command(nodeBin, "--no-warnings", "-e", verifyScript, "--", token).Output()
	if err != nil {
		t.Fatalf("node verify session token failed: %v", err)
	}
	var verified struct {
		Valid bool   `json:"valid"`
		SID   string `json:"sid"`
	}
	if err := json.Unmarshal(out, &verified); err != nil {
		t.Fatalf("parse verify output: %v", err)
	}
	if !verified.Valid {
		t.Fatalf("session token failed Node regex: length=%d", len(token))
	}
	return verified.SID
}

func TestNodeSessionTokenArgv(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not found")
	}
	for _, prefix := range []string{"-", "_", "A", "0"} {
		t.Run("prefix="+prefix, func(t *testing.T) {
			token := prefix + strings.Repeat("0", 42)
			if !crypto.IsValidSessionToken(token) {
				t.Fatal("synthetic session token failed Go validation")
			}
			if nodeSessionID(t, nodeBin, token) != crypto.SessionID(token) {
				t.Fatal("Node SHA-256 of argv[1] differs from Go session ID")
			}
		})
	}
}

// TestCrossStackNodeGoPG16SessionInterop proves zero-relogin upgrade compatibility:
// 1) A legacy Node scrypt user & SHA-256 session directly in PG16 authenticates against Go GET /api/me & /api/admin/*.
// 2) A session created by Go POST /api/auth/login matches the legacy Node SHA-256 session ID format in PG16.
func TestCrossStackNodeGoPG16SessionInterop(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not found")
	}
	f := newFixture(t, nil)
	ctx := context.Background()

	// Step 1: Node node:crypto hashes admin password & mints session token + SHA-256 session ID.
	nodePass := "NodeLegacyAdminPass2026!"
	genScript := `
const crypto = require('node:crypto');
(async () => {
  const salt = crypto.randomBytes(16);
  const dk = await new Promise((res, rej) => crypto.scrypt(process.argv[1], salt, 64, { N: 16384, r: 8, p: 1 }, (e, d) => e ? rej(e) : res(d)));
  const passwordHash = salt.toString('hex') + ':' + dk.toString('hex');
  const token = crypto.randomBytes(32).toString('base64url');
  const sid = crypto.createHash('sha256').update(token).digest('hex');
  process.stdout.write(JSON.stringify({ passwordHash, token, sid }));
})();
`
	out, err := exec.Command(nodeBin, "--no-warnings", "-e", genScript, "--", nodePass).Output()
	if err != nil {
		t.Fatalf("node mint session failed: %v", err)
	}
	var minted struct {
		PasswordHash string `json:"passwordHash"`
		Token        string `json:"token"`
		SID          string `json:"sid"`
	}
	if err := json.Unmarshal(out, &minted); err != nil {
		t.Fatalf("parse node output: %v", err)
	}

	// Insert Node's admin user + session directly into shared PG16 database.
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ('u-node-admin', 'legacy_node_admin', 'admin', $1, 1, false, '{"locale":"zh-CN"}'::jsonb, now())`,
		minted.PasswordHash,
	); err != nil {
		t.Fatalf("insert node user: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO sessions (id, user_id, auth_version, expires_at) VALUES ($1, 'u-node-admin', 1, now() + interval '7 days')`,
		minted.SID,
	); err != nil {
		t.Fatalf("insert node session: %v", err)
	}

	// Node-authenticated admin hits Go GET /api/me AND GET /api/admin/overview WITHOUT re-logging in!
	nodeCookie := &http.Cookie{Name: crypto.SessionCookieName, Value: minted.Token}
	meRec := f.do(http.MethodGet, "/me", nil, nodeCookie, nil)
	if meRec.Code != http.StatusOK {
		t.Fatalf("Node session rejected by Go /api/me: status=%d body=%s", meRec.Code, meRec.Body.String())
	}
	me := decodeJSON[httpx.UserView](t, meRec)
	if me.ID != "u-node-admin" || me.Username != "legacy_node_admin" {
		t.Fatalf("unexpected /me for Node session: %+v", me)
	}
	ovRec := f.do(http.MethodGet, "/admin/overview", nil, nodeCookie, nil)
	if ovRec.Code != http.StatusOK {
		t.Fatalf("Node admin session rejected by Go /api/admin/overview: status=%d body=%s", ovRec.Code, ovRec.Body.String())
	}

	// Step 2: Same legacy Node user logs in through Go POST /api/auth/login -> Go verifies Node scrypt hash
	// and writes a Go session row into PG16; verify Node security.ts computes the exact stored sessions.id!
	goCookie := f.loginAs("legacy_node_admin", nodePass)
	sid := nodeSessionID(t, nodeBin, goCookie.Value)
	var storedUserID string
	var storedAuthVer int
	if err := f.pg.Pool.QueryRow(ctx,
		`SELECT user_id, auth_version FROM sessions WHERE id = $1 AND expires_at > now()`,
		sid,
	).Scan(&storedUserID, &storedAuthVer); err != nil {
		t.Fatalf("Node session ID lookup in PG16 failed: %v", err)
	}
	if storedUserID != "u-node-admin" || storedAuthVer != 1 {
		t.Fatalf("unexpected PG session row for Go cookie: uid=%s ver=%d", storedUserID, storedAuthVer)
	}

	// Step 3: Verify Go-created user timestamps have zero sub-millisecond microseconds so Node's
	// pg/postgres-date Date.toISOString() matches Go FormatTime() 100% identically without rounding drift.
	regRec := f.do(http.MethodPost, "/auth/register", map[string]string{
		"username": "ts_parity_stu",
		"password": "ParityPass2026!!",
	}, nil, nil)
	if regRec.Code != http.StatusCreated {
		t.Fatalf("register ts_parity_stu failed: %d %s", regRec.Code, regRec.Body.String())
	}
	regResp := decodeJSON[httpx.RegisterResponse](t, regRec)
	var pgIsoText string
	if err := f.pg.Pool.QueryRow(ctx,
		`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM users WHERE id = $1`,
		regResp.User.ID,
	).Scan(&pgIsoText); err != nil {
		t.Fatalf("query created_at microseconds: %v", err)
	}
	nodeDateOut, err := exec.Command(nodeBin, "-e", `process.stdout.write(new Date(process.argv[1]).toISOString())`, "--", pgIsoText).Output()
	if err != nil {
		t.Fatalf("node Date.toISOString failed: %v", err)
	}
	if string(nodeDateOut) != regResp.User.CreatedAt {
		t.Fatalf("Node Date.toISOString(%q) = %q != Go createdAt %q", pgIsoText, string(nodeDateOut), regResp.User.CreatedAt)
	}
}
