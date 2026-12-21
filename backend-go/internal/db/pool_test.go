package db_test

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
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

	// UTF-16 length guard: 4 Chinese chars (12 UTF-8 bytes, 4 UTF-16 units) must be rejected.
	if err := db.EnsureBootstrapAdmin(ctx, h.Pool, "admin", "红笔错题"); err == nil {
		t.Fatal("EnsureBootstrapAdmin must reject 4-hanzi password (UTF-16 len 4 < 12)")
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
	if !u.CreatedAt.Equal(u.CreatedAt.Truncate(time.Millisecond)) {
		t.Fatalf("bootstrap admin created_at must be truncated to milliseconds: %v", u.CreatedAt)
	}
	ok, err := crypto.VerifyPassword("BootstrapPass2026!", u.PasswordHash)
	if err != nil || !ok {
		t.Fatalf("bootstrap admin password failed verification: ok=%v err=%v", ok, err)
	}

	// Disable bootstrap-admin and retry with different username: ON CONFLICT DO NOTHING must
	// return clean recovery guidance rather than raw SQLSTATE 23505 users_pkey.
	if _, err := h.Pool.Exec(ctx, `UPDATE users SET disabled = true WHERE id = 'bootstrap-admin'`); err != nil {
		t.Fatalf("disable bootstrap-admin: %v", err)
	}
	if err := db.EnsureBootstrapAdmin(ctx, h.Pool, "admin_new_name", "BootstrapPass2026!"); err == nil ||
		!strings.Contains(err.Error(), "recover it explicitly") {
		t.Fatalf("expected explicit recovery error when bootstrap-admin id conflicts, got: %v", err)
	}

	// Dedicated River pool has relaxed statement_timeout (120s) and disabled lock_timeout (0).
	rPool, err := db.NewPool(ctx, db.RiverPoolConfigFromConfig(&config.Config{
		DatabaseURL:             h.DBURL,
		PGIdleInTxTimeoutMs:     15000,
		RiverDefaultConcurrency: 3,
		RiverAnchorConcurrency:  2,
	}))
	if err != nil {
		t.Fatalf("NewPool river: %v", err)
	}
	defer rPool.Close()
	var rStmt, rLock string
	if err := rPool.QueryRow(ctx, `SHOW statement_timeout`).Scan(&rStmt); err != nil {
		t.Fatalf("SHOW river statement_timeout: %v", err)
	}
	if err := rPool.QueryRow(ctx, `SHOW lock_timeout`).Scan(&rLock); err != nil {
		t.Fatalf("SHOW river lock_timeout: %v", err)
	}
	if rStmt != "2min" || rLock != "0" {
		t.Fatalf("unexpected river pool timeouts: statement=%s lock=%s", rStmt, rLock)
	}
}
