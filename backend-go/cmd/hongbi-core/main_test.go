package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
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
		VNextDatabaseURL:        createVNextDB(t, h),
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

func TestRunWithConfigGracefulShutdownDrainsActiveM2CSSE(t *testing.T) {
	h := testpg.Open(t)

	probeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("find free port: %v", err)
	}
	freePort := probeLn.Addr().(*net.TCPAddr).Port
	_ = probeLn.Close()

	origin := fmt.Sprintf("http://127.0.0.1:%d", freePort)
	cfg := &config.Config{
		Host:                    "127.0.0.1",
		Port:                    freePort,
		DatabaseURL:             h.DBURL,
		VNextDatabaseURL:        createVNextDB(t, h),
		PGMaxConns:              8,
		PGMinConns:              1,
		PGStatementTimeoutMs:    15000,
		PGLockTimeoutMs:         5000,
		PGIdleInTxTimeoutMs:     10000,
		KeyEncryptionKey:        "abababababababababababababababababababababababababababababababab",
		PublicOrigin:            origin,
		StorageDriver:           "local",
		LocalStorageDir:         t.TempDir(),
		WorkDir:                 t.TempDir(),
		PyToolsURL:              "http://127.0.0.1:8010",
		Brand:                   config.DefaultBrandConfig,
		AllowRegistration:       true,
		BootstrapAdminUsername:  "admin",
		BootstrapAdminPassword:  "BootstrapAdminPass2026!",
		RiverWorkersEnabled:     true,
		RiverDefaultConcurrency: 1,
		RiverAnchorConcurrency:  1,
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runWithConfig(ctx, cfg, nil)
	}()

	client := &http.Client{Timeout: 5 * time.Second}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if resp, herr := client.Get(origin + "/api/health"); herr == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
	}

	loginReq, _ := http.NewRequest(http.MethodPost, origin+"/api/auth/login", bytes.NewBufferString(`{"username":"admin","password":"BootstrapAdminPass2026!"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.Header.Set("Origin", origin)
	loginResp, err := client.Do(loginReq)
	if err != nil {
		t.Fatalf("login failed: %v", err)
	}
	defer loginResp.Body.Close()
	var sessionCookie *http.Cookie
	for _, c := range loginResp.Cookies() {
		if c.Name == crypto.SessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatalf("expected session cookie on login, status=%d", loginResp.StatusCode)
	}

	_, err = h.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 SELECT 'p-main-sse', id, '停机排水测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', now(), now()
		 FROM users WHERE username = 'admin' LIMIT 1`,
	)
	if err != nil {
		t.Fatalf("seed paper: %v", err)
	}
	_, err = h.Pool.Exec(context.Background(),
		`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, published, show_answers, high_res, solve_before_grade, recheck_mode, created_at)
		 SELECT 'b-main-sse', id, '停机排水测试批次', '', '[]'::jsonb, '', false, false, false, false, 'off', now()
		 FROM users WHERE username = 'admin' LIMIT 1`,
	)
	if err != nil {
		t.Fatalf("seed batch: %v", err)
	}

	sseClient := &http.Client{}
	sseReq, _ := http.NewRequest(http.MethodGet, origin+"/api/papers/p-main-sse/events", nil)
	sseReq.AddCookie(sessionCookie)
	sseResp, err := sseClient.Do(sseReq)
	if err != nil {
		t.Fatalf("connect paper SSE: %v", err)
	}
	defer sseResp.Body.Close()

	sc := bufio.NewScanner(sseResp.Body)
	gotSnapshot := false
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "event: snapshot") {
			gotSnapshot = true
			break
		}
	}
	if !gotSnapshot {
		t.Fatal("did not receive initial paper SSE snapshot")
	}

	batchSSEReq, _ := http.NewRequest(http.MethodGet, origin+"/api/batches/b-main-sse/events", nil)
	batchSSEReq.AddCookie(sessionCookie)
	batchSSEResp, err := sseClient.Do(batchSSEReq)
	if err != nil {
		t.Fatalf("connect batch SSE: %v", err)
	}
	defer batchSSEResp.Body.Close()

	batchSC := bufio.NewScanner(batchSSEResp.Body)
	gotBatchSnapshot := false
	for batchSC.Scan() {
		if strings.HasPrefix(batchSC.Text(), "event: snapshot") {
			gotBatchSnapshot = true
			break
		}
	}
	if !gotBatchSnapshot {
		t.Fatal("did not receive initial batch SSE snapshot")
	}

	// Cancel runWithConfig context while both M2-C Paper SSE and M3-B Batch SSE are open —
	// CloseM2CHubs + CloseM3BHubs must release both immediately!
	shutdownStart := time.Now()
	cancel()

	select {
	case runErr := <-done:
		if runErr != nil {
			t.Fatalf("expected clean graceful shutdown with nil error, got: %v", runErr)
		}
		if elapsed := time.Since(shutdownStart); elapsed > 5*time.Second {
			t.Fatalf("graceful shutdown took too long (%s); SSE stream blocked HTTP drain", elapsed)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runWithConfig hung during graceful shutdown with active M2-C SSE connection")
	}
}

func TestBuildStorageS3ValidationAndSecretRedaction(t *testing.T) {
	const secret = "super-secret-r2-access-key-never-leak"

	for _, tc := range []struct {
		name string
		cfg  config.Config
	}{
		{
			name: "missing-bucket",
			cfg:  config.Config{StorageDriver: "s3", S3AccessKeyID: "ak", S3SecretAccessKey: secret},
		},
		{
			name: "missing-credentials",
			cfg:  config.Config{StorageDriver: "s3", S3Bucket: "hongbi-prod"},
		},
		{
			name: "embedded-credentials-in-endpoint",
			cfg: config.Config{
				StorageDriver:     "s3",
				S3Bucket:          "hongbi-prod",
				S3Endpoint:        "https://ak:" + secret + "@s3.example.com",
				S3AccessKeyID:     "ak",
				S3SecretAccessKey: secret,
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := buildStorage(&tc.cfg)
			if err == nil {
				t.Fatalf("expected error for incomplete/invalid s3 config %s", tc.name)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("buildStorage error leaked secret key: %v", err)
			}
		})
	}

	// Valid S3 configuration constructs *storage.S3Store cleanly with WorkDir wired as TempDir.
	workTmp := t.TempDir()
	store, err := buildStorage(&config.Config{
		StorageDriver:     "s3",
		WorkDir:           workTmp,
		S3Bucket:          "hongbi-prod",
		S3Region:          "auto",
		S3Endpoint:        "https://acct.r2.cloudflarestorage.com",
		S3PathStyle:       true,
		S3Prefix:          "v4/assets",
		S3AccessKeyID:     "AKIAEXAMPLE",
		S3SecretAccessKey: secret,
	})
	if err != nil || store == nil {
		t.Fatalf("expected valid S3Store, got store=%v err=%v", store, err)
	}
}

func TestRunLocalProbe_CustomHostAndWildcardFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ready" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	parts := strings.Split(addr, ":")
	host, port := parts[0], parts[1]

	t.Setenv("HOST", host)
	t.Setenv("GO_PORT", port)
	if err := runLocalProbe("/api/ready"); err != nil {
		t.Fatalf("runLocalProbe explicit HOST=%s: %v", host, err)
	}
	t.Setenv("HOST", "0.0.0.0")
	if err := runLocalProbe("/api/ready"); err != nil {
		t.Fatalf("runLocalProbe wildcard HOST=0.0.0.0: %v", err)
	}
}
