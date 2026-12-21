package httpx_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestClientIPAndRequestSchemeTrustProxy(t *testing.T) {
	prefixes, err := config.ParseTrustProxy("172.30.0.0/24")
	if err != nil {
		t.Fatalf("ParseTrustProxy: %v", err)
	}

	// Untrusted peer cannot spoof X-Forwarded-For or X-Forwarded-Proto
	untrusted := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	untrusted.RemoteAddr = "203.0.113.5:1234"
	untrusted.Header.Set("X-Forwarded-For", "198.51.100.99")
	untrusted.Header.Set("X-Forwarded-Proto", "https")
	if got := httpx.ClientIP(untrusted, prefixes); got != "203.0.113.5" {
		t.Fatalf("untrusted peer spoofed IP: got %q", got)
	}
	if got := httpx.RequestScheme(untrusted, prefixes); got != "http" {
		t.Fatalf("untrusted peer spoofed scheme: got %q", got)
	}

	// Trusted proxy peer extracts client IP and forwarded proto
	trusted := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	trusted.RemoteAddr = "172.30.0.2:44321"
	trusted.Header.Set("X-Forwarded-For", "198.51.100.77, 172.30.0.10")
	trusted.Header.Set("X-Forwarded-Proto", "https")
	if got := httpx.ClientIP(trusted, prefixes); got != "198.51.100.77" {
		t.Fatalf("trusted proxy client IP mismatch: got %q", got)
	}
	if got := httpx.RequestScheme(trusted, prefixes); got != "https" {
		t.Fatalf("trusted proxy scheme mismatch: got %q", got)
	}
}

func TestRegisterSwitchAndTeacherInviteCode(t *testing.T) {
	// ALLOW_REGISTRATION=false -> 403
	fClosed := newFixture(t, func(cfg *config.Config) {
		cfg.AllowRegistration = false
	})
	if rec := fClosed.do(http.MethodPost, "/auth/register", map[string]string{
		"username": "closed_stu", "password": "StudentPassword123!",
	}, nil, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when registration disabled, got %d", rec.Code)
	}

	// TEACHER_INVITE_CODE set -> valid code registers teacher, wrong code returns 400
	fInvite := newFixture(t, func(cfg *config.Config) {
		cfg.TeacherInviteCode = "TEACH-2026-SECRET"
	})
	if bad := fInvite.do(http.MethodPost, "/auth/register", map[string]string{
		"username": "t_bad", "password": "TeacherPassword123!", "inviteCode": "WRONG",
	}, nil, nil); bad.Code != http.StatusBadRequest {
		t.Fatalf("invalid inviteCode expected 400, got %d", bad.Code)
	}
	okRec := fInvite.do(http.MethodPost, "/auth/register", map[string]string{
		"username": "t_invite_ok", "password": "TeacherPassword123!", "inviteCode": "TEACH-2026-SECRET",
	}, nil, nil)
	if okRec.Code != http.StatusCreated {
		t.Fatalf("valid inviteCode expected 201, got %d %s", okRec.Code, okRec.Body.String())
	}
	res := decodeJSON[httpx.RegisterResponse](t, okRec)
	if res.User.Role != "teacher" || res.JoinedClass != nil {
		t.Fatalf("expected teacher with nil joinedClass, got %+v", res)
	}
}
