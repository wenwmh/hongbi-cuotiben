package main

import (
	"context"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

func TestRunWithConfigNoDeadlockOnPortConflictAndBootstrapFailFast(t *testing.T) {
	h := testpg.Open(t)

	// 1. Empty DB with empty BOOTSTRAP_ADMIN_PASSWORD must fail fast (P2-1).
	cfgNoBoot := &config.Config{
		Host:                    "127.0.0.1",
		Port:                    0,
		DatabaseURL:             h.DBURL,
		PGMaxConns:              6,
		PGMinConns:              1,
		PGStatementTimeoutMs:    15000,
		PGLockTimeoutMs:         5000,
		PGIdleInTxTimeoutMs:     10000,
		KeyEncryptionKey:        "abababababababababababababababababababababababababababababababab",
		PublicOrigin:            "http://127.0.0.1:8080",
		StorageDriver:           "local",
		LocalStorageDir:         t.TempDir(),
		PyToolsURL:              "http://127.0.0.1:8010",
		Brand:                   config.DefaultBrandConfig,
		AllowRegistration:       true,
		BootstrapAdminUsername:  "admin",
		BootstrapAdminPassword:  "",
		RiverWorkersEnabled:     true,
		RiverDefaultConcurrency: 1,
		RiverAnchorConcurrency:  1,
	}
	err := runWithConfig(context.Background(), cfgNoBoot, nil)
	if err == nil || !strings.Contains(err.Error(), "BOOTSTRAP_ADMIN_PASSWORD") {
		t.Fatalf("expected fail-fast bootstrap admin error when password empty, got: %v", err)
	}

	// 2. Occupied port must return EADDRINUSE promptly without deadlocking pool.Close() (R2 P0-1).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("occupy local port: %v", err)
	}
	defer ln.Close()
	occupiedPort := ln.Addr().(*net.TCPAddr).Port

	cfgOccupied := *cfgNoBoot
	cfgOccupied.Port = occupiedPort
	cfgOccupied.BootstrapAdminPassword = "BootstrapAdminPass2026!"

	done := make(chan error, 1)
	go func() {
		done <- runWithConfig(context.Background(), &cfgOccupied, nil)
	}()

	select {
	case runErr := <-done:
		if runErr == nil || !strings.Contains(runErr.Error(), "http server failed") {
			t.Fatalf("expected http server failed error on occupied port, got: %v", runErr)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("runWithConfig deadlocked on port conflict instead of shutting down cleanly")
	}
}
