package main

import (
	"context"
	"net/url"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func createVNextDB(t *testing.T, h *testpg.Harness) string {
	t.Helper()
	u, err := url.Parse(h.DBURL)
	if err != nil {
		t.Fatal(err)
	}
	name := h.DBName + "_vnext"
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := h.Pool.Exec(t.Context(), "CREATE DATABASE "+ident+" TEMPLATE template0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := h.Pool.Exec(context.Background(), "DROP DATABASE "+ident+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u.Path = "/" + name
	return u.String()
}

func TestDatabaseGuardBeforeConnect(t *testing.T) {
	cfg := &config.Config{DatabaseURL: "postgres://legacy@db:5432/hongbi"}
	for _, tc := range []struct{ dsn, want string }{
		{"  ", "VNEXT_DATABASE_URL is required"},
		{"postgres://user:secret@db:bad-port/hongbi", "invalid VNEXT_DATABASE_URL"},
		{"host=DB port=5432 dbname=hongbi user=other password=secret search_path=other", separateDB},
	} {
		cfg.VNextDatabaseURL = tc.dsn
		_, _, err := openDatabases(t.Context(), cfg, nil)
		if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("want sanitized error containing %q, got %v", tc.want, err)
		}
	}
}

func TestDatabaseGuardBeforeMigrations(t *testing.T) {
	h := testpg.Open(t)
	ctx := t.Context()
	legacy, err := pgx.ParseConfig(h.DBURL)
	if err != nil {
		t.Fatal(err)
	}
	if err := checkDatabaseIdentity(ctx, h.Pool, legacy); err == nil || !strings.Contains(err.Error(), "system_identifier") {
		t.Fatalf("same live database accepted: %v", err)
	}

	// A different database with a legacy ledger is still unsafe to migrate.
	other := testpg.Open(t)
	cfg := &config.Config{DatabaseURL: h.DBURL, VNextDatabaseURL: other.DBURL}
	if _, _, err := openDatabases(ctx, cfg, nil); err == nil || !strings.Contains(err.Error(), "refusing legacy") {
		t.Fatalf("want vNext migration failure, got %v", err)
	}

	u, err := url.Parse(h.DBURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path += "_missing"
	cfg.VNextDatabaseURL = u.String()
	if _, _, err := openDatabases(ctx, cfg, nil); err == nil || !strings.Contains(err.Error(), "connect VNEXT_DATABASE_URL") {
		t.Fatalf("want vNext connection failure, got %v", err)
	}
}
