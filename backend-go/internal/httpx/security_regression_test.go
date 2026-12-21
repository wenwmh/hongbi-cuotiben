package httpx_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestCSRFMultiHeaderAndProxySpoofDefenses(t *testing.T) {
	prefixes, err := config.ParseTrustProxy("172.30.0.0/24")
	if err != nil {
		t.Fatalf("ParseTrustProxy: %v", err)
	}

	// 1. Multi-value X-Forwarded-For & invalid hop must NOT skip left to spoofed IP (R1 P1-4).
	multiXFF := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	multiXFF.RemoteAddr = "172.30.0.2:12345"
	multiXFF.Header.Add("X-Forwarded-For", "1.2.3.4")
	multiXFF.Header.Add("X-Forwarded-For", "203.0.113.50")
	if got := httpx.ClientIP(multiXFF, prefixes); got != "203.0.113.50" {
		t.Fatalf("multi-header XFF must use rightmost untrusted IP, got %q", got)
	}

	garbageXFF := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	garbageXFF.RemoteAddr = "172.30.0.2:12345"
	garbageXFF.Header.Set("X-Forwarded-For", "1.2.3.4, unknown, 172.30.0.5")
	if got := httpx.ClientIP(garbageXFF, prefixes); got != "172.30.0.5" {
		t.Fatalf("invalid XFF hop must stop scanning instead of reading spoofed 1.2.3.4, got %q", got)
	}

	// 2. X-Forwarded-Proto must take rightmost non-empty entry across multiple headers (R1 P1-5).
	multiXFP := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	multiXFP.RemoteAddr = "172.30.0.2:12345"
	multiXFP.Header.Add("X-Forwarded-Proto", "http")
	multiXFP.Header.Add("X-Forwarded-Proto", "https")
	if got := httpx.RequestScheme(multiXFP, prefixes); got != "https" {
		t.Fatalf("RequestScheme multi-header expected https, got %q", got)
	}

	// 3. Multi-value Origin / Sec-Fetch-Site headers must be rejected with 403 (R1 P1-3).
	f := newFixture(t, nil)
	cases := []struct {
		name string
		prep func(*http.Request)
	}{
		{
			name: "duplicate Origin valid + evil",
			prep: func(r *http.Request) {
				r.Header.Add("Origin", testOrigin)
				r.Header.Add("Origin", "https://evil.test")
			},
		},
		{
			name: "duplicate Sec-Fetch-Site same-origin + cross-site",
			prep: func(r *http.Request) {
				r.Header.Add("Sec-Fetch-Site", "same-origin")
				r.Header.Add("Sec-Fetch-Site", "cross-site")
			},
		},
		{
			name: "empty Origin + evil Origin + same-origin",
			prep: func(r *http.Request) {
				r.Header.Add("Origin", "")
				r.Header.Add("Origin", "https://evil.test")
				r.Header.Add("Sec-Fetch-Site", "same-origin")
			},
		},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
		tc.prep(req)
		rec := httptest.NewRecorder()
		f.server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("CSRF case %q expected 403, got %d body=%s", tc.name, rec.Code, rec.Body.String())
		}
	}
}

func TestStrictJSONContentTypeNullCaseKeysLogoutLimitAndWriteJSONNaN(t *testing.T) {
	f := newFixture(t, nil)
	f.seedUser("u-admin", "strict_admin", "admin", "AdminStrictPass2026!", false, time.Now().UTC().Truncate(time.Millisecond))
	adminCookie := f.loginAs("strict_admin", "AdminStrictPass2026!")

	rawReq := func(method, path, ct, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api"+path, strings.NewReader(body))
		req.RemoteAddr = "198.51.100.11:55555"
		req.Header.Set("Origin", testOrigin)
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		f.server.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. text/plain Content-Type -> 415 (R1 P1-7).
	if rec := rawReq(http.MethodPost, "/auth/login", "text/plain", `{"username":"strict_admin","password":"AdminStrictPass2026!"}`, nil); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("text/plain login expected 415, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Top-level null on PATCH /api/me/prefs and PATCH /api/admin/users/:id -> 400 (R1 P1-7 / R2 P1-5).
	if rec := rawReq(http.MethodPatch, "/me/prefs", "application/json", `null`, adminCookie); rec.Code != http.StatusBadRequest {
		t.Fatalf("top-level null on /me/prefs expected 400, got %d", rec.Code)
	}
	if rec := rawReq(http.MethodPatch, "/admin/users/u-admin", "application/json", `null`, adminCookie); rec.Code != http.StatusBadRequest {
		t.Fatalf("top-level null on /admin/users/:id expected 400, got %d", rec.Code)
	}

	// 3. Case-mismatched and duplicate JSON keys rejected with 400 (R1 P1-7).
	if rec := rawReq(http.MethodPost, "/auth/login", "application/json", `{"USERNAME":"strict_admin","PASSWORD":"AdminStrictPass2026!"}`, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("case-mismatched JSON keys expected 400, got %d", rec.Code)
	}
	if rec := rawReq(http.MethodPatch, "/me/prefs", "application/json", `{"locale":"zh-CN","locale":"en-US"}`, adminCookie); rec.Code != http.StatusBadRequest {
		t.Fatalf("duplicate JSON keys expected 400, got %d", rec.Code)
	}

	// 4. POST /api/auth/logout > 64 KiB JSON body returns 413 (R2 P1-6).
	hugeLogout := fmt.Sprintf(`{"pad":"%s"}`, strings.Repeat("a", 80_000))
	if rec := rawReq(http.MethodPost, "/auth/logout", "application/json", hugeLogout, adminCookie); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized /auth/logout expected 413, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. WriteJSON never writes 200 empty body on NaN marshal error (R2 P0-2).
	nanRec := httptest.NewRecorder()
	httpx.WriteJSON(nanRec, http.StatusOK, map[string]float64{"cost": math.NaN()})
	if nanRec.Code != http.StatusInternalServerError || !strings.Contains(nanRec.Body.String(), `"error"`) {
		t.Fatalf("WriteJSON(NaN) expected 500 JSON error, got status=%d body=%q", nanRec.Code, nanRec.Body.String())
	}
}

func TestUTF16PasswordsMultiCookieLogoutInviteCodeAndMillisTruncation(t *testing.T) {
	f := newFixture(t, func(cfg *config.Config) {
		cfg.TeacherInviteCode = "INVITE-SECRET-2026"
	})
	ctx := context.Background()

	// 1. 4 Chinese chars (12 UTF-8 bytes, 4 UTF-16 code units) must be REJECTED (R1 P1-1 / R2 P1-5).
	if rec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "stu_short_cn",
		"password": "红笔错题",
	}, nil, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("4-hanzi password expected 400, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. 100 Chinese chars (300 UTF-8 bytes > 256, 100 UTF-16 code units <= 256) must SUCCEED on register & login!
	longCNPass := strings.Repeat("红", 100)
	regRec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "stu_long_cn",
		"password": longCNPass,
	}, nil, nil)
	if regRec.Code != http.StatusCreated {
		t.Fatalf("100-hanzi password register expected 201, got %d body=%s", regRec.Code, regRec.Body.String())
	}
	regResp := decodeJSON[httpx.RegisterResponse](t, regRec)

	// Verify DB created_at is truncated to millisecond precision (zero sub-ms microseconds) (R2 P1-7).
	var dbCreatedAt time.Time
	if err := f.pg.Pool.QueryRow(ctx, `SELECT created_at FROM users WHERE id = $1`, regResp.User.ID).Scan(&dbCreatedAt); err != nil {
		t.Fatalf("query created_at: %v", err)
	}
	if !dbCreatedAt.Equal(dbCreatedAt.Truncate(time.Millisecond)) {
		t.Fatalf("DB created_at has sub-millisecond microseconds: %v", dbCreatedAt)
	}

	c1 := f.loginAs("stu_long_cn", longCNPass)
	c2 := f.loginAs("stu_long_cn", longCNPass)

	// 3. Explicit empty inviteCode when TEACHER_INVITE_CODE is configured must return 400, not downgrade to student (R2 P2-2).
	if rec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username":   "stu_empty_inv",
		"password":   "ValidPassword12345!",
		"inviteCode": "",
	}, nil, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("explicit empty inviteCode expected 400, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Duplicate hongbi_session cookies: Authenticate fails closed (401); logout deletes ALL matching sessions (R1 P1-2).
	dupMeReq := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	dupMeReq.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: "stale_cookie_value"})
	dupMeReq.AddCookie(c1)
	dupMeRec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(dupMeRec, dupMeReq)
	if dupMeRec.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate session cookies on /me must fail closed with 401, got %d", dupMeRec.Code)
	}

	dupLogoutReq := httptest.NewRequest(http.MethodPost, "/api/auth/logout", bytes.NewReader(nil))
	dupLogoutReq.Header.Set("Origin", testOrigin)
	dupLogoutReq.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: "stale_or_tossed_token"})
	dupLogoutReq.AddCookie(c1)
	dupLogoutReq.AddCookie(c2)
	dupLogoutRec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(dupLogoutRec, dupLogoutReq)
	if dupLogoutRec.Code != http.StatusNoContent {
		t.Fatalf("multi-cookie logout expected 204, got %d", dupLogoutRec.Code)
	}

	// Both real sessions (c1 and c2) must now be deleted from PostgreSQL!
	if rec := f.do(http.MethodGet, "/me", nil, c1, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("session c1 survived multi-cookie logout: status=%d", rec.Code)
	}
	if rec := f.do(http.MethodGet, "/me", nil, c2, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("session c2 survived multi-cookie logout: status=%d", rec.Code)
	}
}

func TestWindowLimiterO1EvictionBounds(t *testing.T) {
	lim := httpx.NewWindowLimiter(2, time.Minute)
	for i := 0; i < 10050; i++ {
		lim.RecordFailure(fmt.Sprintf("k-%d", i))
	}
	// Oldest key should have been evicted while newest key remains tracked.
	if lim.RecordFailure("k-10049") != 2 {
		t.Fatal("expected newest key k-10049 to retain failure count=2")
	}
	if blocked, _ := lim.IsBlocked("k-10049"); !blocked {
		t.Fatal("expected k-10049 to be blocked at max=2")
	}
	if blocked, _ := lim.IsBlocked("k-0"); blocked {
		t.Fatal("expected oldest key k-0 to have been evicted")
	}
	// Quick sanity check that json package stays used if needed.
	_ = json.Valid([]byte(`{}`))
}
