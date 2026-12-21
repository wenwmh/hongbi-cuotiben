package db_test

import (
	"context"
	"os"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

func TestPoolSafetyTimeoutsAndBootstrapAdmin(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()

	// Verify PG16 session safety timeouts are active on pool connections (Track 2 P1-9).
	var stmtTimeout, lockTimeout, idleTxTimeout string
	if err := h.Pool.QueryRow(ctx, `SHOW statement_timeout`).Scan(&stmtTimeout); err != nil {
		t.Fatalf("SHOW statement_timeout: %v", err)
	}
	if err := h.Pool.QueryRow(ctx, `SHOW lock_timeout`).Scan(&lockTimeout); err != nil {
		t.Fatalf("SHOW lock_timeout: %v", err)
	}
	if err := h.Pool.QueryRow(ctx, `SHOW idle_in_transaction_session_timeout`).Scan(&idleTxTimeout); err != nil {
		t.Fatalf("SHOW idle_in_transaction_session_timeout: %v", err)
	}
	if stmtTimeout != "15s" || lockTimeout != "5s" || idleTxTimeout != "10s" {
		t.Fatalf("unexpected PG timeouts: statement=%s lock=%s idle_tx=%s", stmtTimeout, lockTimeout, idleTxTimeout)
	}

	// EnsureBootstrapAdmin creates admin idempotently and verifies password with scrypt.
	if err := db.EnsureBootstrapAdmin(ctx, h.Pool, "Admin_Boot", "BootstrapPass2026!"); err != nil {
		t.Fatalf("EnsureBootstrapAdmin first call: %v", err)
	}
	if err := db.EnsureBootstrapAdmin(ctx, h.Pool, "Admin_Boot", "DifferentPass2026!"); err != nil {
		t.Fatalf("EnsureBootstrapAdmin second call should be idempotent no-op: %v", err)
	}

	u, err := sqlcgen.New(h.Pool).GetUserByUsername(ctx, "admin_boot")
	if err != nil {
		t.Fatalf("GetUserByUsername bootstrap admin: %v", err)
	}
	if u.Role != "admin" || u.Disabled {
		t.Fatalf("unexpected bootstrap admin row: %+v", u)
	}
	ok, err := crypto.VerifyPassword("BootstrapPass2026!", u.PasswordHash)
	if err != nil || !ok {
		t.Fatalf("bootstrap admin password failed verification: ok=%v err=%v", ok, err)
	}
}
