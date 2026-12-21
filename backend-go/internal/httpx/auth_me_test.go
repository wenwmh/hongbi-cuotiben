package httpx_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestHealthBrandAndCSRFSecurityHeaders(t *testing.T) {
	f := newFixture(t, nil)

	healthRec := f.do(http.MethodGet, "/health", nil, nil, nil)
	if healthRec.Code != http.StatusOK {
		t.Fatalf("GET /health status=%d body=%s", healthRec.Code, healthRec.Body.String())
	}
	if healthRec.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("missing Cache-Control header: %q", healthRec.Header().Get("Cache-Control"))
	}
	if healthRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header: %q", healthRec.Header().Get("X-Content-Type-Options"))
	}
	hBody := decodeJSON[httpx.OKResponse](t, healthRec)
	if !hBody.OK {
		t.Fatal("expected health ok=true")
	}

	brandRec := f.do(http.MethodGet, "/brand", nil, nil, nil)
	if brandRec.Code != http.StatusOK {
		t.Fatalf("GET /brand status=%d", brandRec.Code)
	}
	brand := decodeJSON[config.BrandConfig](t, brandRec)
	if brand != config.DefaultBrandConfig {
		t.Fatalf("brand mismatch: got %+v want %+v", brand, config.DefaultBrandConfig)
	}

	// CSRF checks on POST
	noOrigin := f.do(http.MethodPost, "/auth/logout", nil, nil, map[string]string{"__no_origin": "1"})
	if noOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without Origin/Sec-Fetch-Site, got %d", noOrigin.Code)
	}
	badOrigin := f.do(http.MethodPost, "/auth/logout", nil, nil, map[string]string{"Origin": "https://evil.example"})
	if badOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on mismatched Origin, got %d", badOrigin.Code)
	}
	crossSite := f.do(http.MethodPost, "/auth/logout", nil, nil, map[string]string{
		"Origin":         testOrigin,
		"Sec-Fetch-Site": "cross-site",
	})
	if crossSite.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on Sec-Fetch-Site: cross-site, got %d", crossSite.Code)
	}
	sameOriginFetch := f.do(http.MethodPost, "/auth/logout", nil, nil, map[string]string{
		"__no_origin":    "1",
		"Sec-Fetch-Site": "same-origin",
	})
	if sameOriginFetch.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for Sec-Fetch-Site: same-origin without Origin, got %d", sameOriginFetch.Code)
	}
}

func TestAuthLifecycleRateLimitAndPasswordRotation(t *testing.T) {
	f := newFixture(t, nil)
	ctx := context.Background()

	// Unauthenticated /me returns 401
	if rec := f.do(http.MethodGet, "/me", nil, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauth /me, got %d", rec.Code)
	}

	// Seed a teacher and class so student can register with classCode
	f.seedUser("u-t1", "teacher_one", "teacher", "TeacherPass12345!", false, time.Now().UTC())
	f.seedUser("u-dis", "disabled_u", "student", "DisabledPass12345!", true, time.Now().UTC())
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-1', 'u-t1', '高一1班', '654321', now())`,
	); err != nil {
		t.Fatalf("seed class: %v", err)
	}

	// Reject unknown fields (strictObject parity) & invalid classCode
	if rec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "stu_bad", "password": "StudentPassword123!", "role": "admin",
	}, nil, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on extra role field, got %d", rec.Code)
	}
	if rec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "stu_badcls", "password": "StudentPassword123!", "classCode": "999999",
	}, nil, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on nonexistent classCode, got %d", rec.Code)
	}

	// Student self-registration with valid classCode -> 201 + cookie + joinedClass
	regRec := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "  Stu_Alpha  ", "password": "StudentPassword123!", "classCode": "654321",
	}, nil, nil)
	if regRec.Code != http.StatusCreated {
		t.Fatalf("register expected 201, got %d body=%s", regRec.Code, regRec.Body.String())
	}
	regBody := decodeJSON[httpx.RegisterResponse](t, regRec)
	if regBody.User.Username != "stu_alpha" || regBody.User.Role != "student" {
		t.Fatalf("unexpected registered user: %+v", regBody.User)
	}
	if regBody.JoinedClass == nil || regBody.JoinedClass.Code != "654321" {
		t.Fatalf("expected joinedClass 654321, got %+v", regBody.JoinedClass)
	}
	var regCookie *http.Cookie
	for _, c := range regRec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			regCookie = c
		}
	}
	if regCookie == nil || !regCookie.HttpOnly || !regCookie.Secure || regCookie.Path != "/api" || regCookie.MaxAge != crypto.SessionTTLSeconds {
		t.Fatalf("unexpected session cookie attrs: %+v", regCookie)
	}

	// Duplicate username -> 409
	if dup := f.do(http.MethodPost, "/auth/register", map[string]any{
		"username": "stu_alpha", "password": "StudentPassword123!",
	}, nil, nil); dup.Code != http.StatusConflict {
		t.Fatalf("expected 409 on duplicate username, got %d", dup.Code)
	}

	// GET /api/me with registered session cookie -> 200
	meRec := f.do(http.MethodGet, "/me", nil, regCookie, nil)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /me failed: %d %s", meRec.Code, meRec.Body.String())
	}
	meUser := decodeJSON[httpx.UserView](t, meRec)
	if meUser.Username != "stu_alpha" || meUser.Prefs.Locale != "zh-CN" || meUser.Prefs.EmbeddingMode != "auto" {
		t.Fatalf("unexpected /me payload: %+v", meUser)
	}

	// Disabled account blocked on login -> 401
	if disRec := f.do(http.MethodPost, "/auth/login", map[string]string{
		"username": "disabled_u", "password": "DisabledPass12345!",
	}, nil, nil); disRec.Code != http.StatusUnauthorized {
		t.Fatalf("disabled account login expected 401, got %d", disRec.Code)
	}

	// Login rate limiting: 8 failures -> 9th blocked with 429 + Retry-After
	for i := 0; i < 8; i++ {
		rec := f.do(http.MethodPost, "/auth/login", map[string]string{
			"username": "stu_alpha", "password": "wrong-password",
		}, nil, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d expected 401, got %d", i+1, rec.Code)
		}
	}
	throttled := f.do(http.MethodPost, "/auth/login", map[string]string{
		"username": "stu_alpha", "password": "StudentPassword123!",
	}, nil, nil)
	if throttled.Code != http.StatusTooManyRequests || throttled.Header().Get("Retry-After") == "" {
		t.Fatalf("expected 429 with Retry-After, got status=%d retry=%q", throttled.Code, throttled.Header().Get("Retry-After"))
	}

	// PATCH /api/me/password: wrong old password -> 401
	if badPw := f.do(http.MethodPatch, "/me/password", map[string]string{
		"oldPassword": "WrongOldPassword!", "newPassword": "BrandNewPassword123!",
	}, regCookie, nil); badPw.Code != http.StatusUnauthorized {
		t.Fatalf("wrong oldPassword expected 401, got %d", badPw.Code)
	}

	// Valid password change revokes old session cookie and issues new valid cookie
	oldCookie := regCookie
	pwRec := f.do(http.MethodPatch, "/me/password", map[string]string{
		"oldPassword": "StudentPassword123!", "newPassword": "BrandNewPassword123!",
	}, oldCookie, nil)
	if pwRec.Code != http.StatusOK {
		t.Fatalf("PATCH /me/password failed: %d %s", pwRec.Code, pwRec.Body.String())
	}
	var newCookie *http.Cookie
	for _, c := range pwRec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			newCookie = c
		}
	}
	if newCookie == nil || newCookie.Value == oldCookie.Value {
		t.Fatalf("expected rotated session cookie, got %+v", newCookie)
	}
	if oldMe := f.do(http.MethodGet, "/me", nil, oldCookie, nil); oldMe.Code != http.StatusUnauthorized {
		t.Fatalf("old cookie must be revoked after password change, got %d", oldMe.Code)
	}
	if newMe := f.do(http.MethodGet, "/me", nil, newCookie, nil); newMe.Code != http.StatusOK {
		t.Fatalf("new cookie must succeed after password change, got %d", newMe.Code)
	}

	// Logout clears cookie & removes DB session row
	outRec := f.do(http.MethodPost, "/auth/logout", nil, newCookie, nil)
	if outRec.Code != http.StatusNoContent {
		t.Fatalf("POST /auth/logout expected 204, got %d", outRec.Code)
	}
	if afterLogout := f.do(http.MethodGet, "/me", nil, newCookie, nil); afterLogout.Code != http.StatusUnauthorized {
		t.Fatalf("session must fail after logout, got %d", afterLogout.Code)
	}
}
