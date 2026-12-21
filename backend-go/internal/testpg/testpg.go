package testpg

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// Harness provides an isolated real PostgreSQL 16 database migrated with
// packages/db/migrations/0000..0014*.sql + River migrations — zero MemoryRepositories.
type Harness struct {
	Pool   *pgxpool.Pool
	DBURL  string
	DBName string
}

var (
	tplOnce sync.Once
	tplName string
	tplErr  error
)

// Open creates a fresh isolated PostgreSQL 16 database cloned from a migrated template DB
// and drops it automatically on t.Cleanup. Skips only when TEST_DATABASE_URL is unset
// unless REQUIRE_PG_TESTS=1 is set (in which case it fails fast).
func Open(t testing.TB) *Harness {
	t.Helper()
	baseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if baseURL == "" {
		if os.Getenv("REQUIRE_PG_TESTS") == "1" {
			t.Fatal("TEST_DATABASE_URL is required when REQUIRE_PG_TESTS=1")
		}
		t.Skip("TEST_DATABASE_URL is not set; skipping real PG16 test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	templateDB, err := ensureTemplate(ctx, baseURL)
	if err != nil {
		t.Fatalf("prepare PG16 template database: %v", err)
	}

	dbName := "hongbi_t_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
	adminConn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		t.Fatalf("connect PG16 admin db: %v", err)
	}
	createSQL := fmt.Sprintf("CREATE DATABASE %s TEMPLATE %s", quoteIdent(dbName), quoteIdent(templateDB))
	if _, err := adminConn.Exec(ctx, createSQL); err != nil {
		_ = adminConn.Close(ctx)
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	_ = adminConn.Close(ctx)

	dbURL, err := replaceDatabaseName(baseURL, dbName)
	if err != nil {
		t.Fatalf("build test db url: %v", err)
	}
	pool, err := db.NewPool(ctx, db.PoolConfig{
		DatabaseURL:        dbURL,
		MaxConns:           10,
		MinConns:           1,
		StatementTimeoutMs: 15000,
		LockTimeoutMs:      5000,
		IdleInTxTimeoutMs:  10000,
	})
	if err != nil {
		t.Fatalf("open test pgxpool: %v", err)
	}

	t.Cleanup(func() {
		pool.Close()
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer dropCancel()
		conn, err := pgx.Connect(dropCtx, baseURL)
		if err != nil {
			return
		}
		defer conn.Close(dropCtx)
		_, _ = conn.Exec(dropCtx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", quoteIdent(dbName)))
	})

	return &Harness{Pool: pool, DBURL: dbURL, DBName: dbName}
}

// CleanupTemplate drops the process-scoped template DB (optional call from TestMain).
func CleanupTemplate() {
	baseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if baseURL == "" || tplName == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		return
	}
	defer conn.Close(ctx)
	_, _ = conn.Exec(ctx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", quoteIdent(tplName)))
}

func ensureTemplate(ctx context.Context, baseURL string) (string, error) {
	tplOnce.Do(func() {
		name := "hongbi_tpl_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
		adminConn, err := pgx.Connect(ctx, baseURL)
		if err != nil {
			tplErr = fmt.Errorf("connect admin db: %w", err)
			return
		}
		defer adminConn.Close(ctx)

		if _, err := adminConn.Exec(ctx, "CREATE DATABASE "+quoteIdent(name)); err != nil {
			tplErr = fmt.Errorf("create template db %s: %w", name, err)
			return
		}

		tplURL, err := replaceDatabaseName(baseURL, name)
		if err != nil {
			tplErr = err
			return
		}

		if err := ApplyRepoMigrations(ctx, tplURL); err != nil {
			_, _ = adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
			tplErr = err
			return
		}

		pool, err := pgxpool.New(ctx, tplURL)
		if err != nil {
			_, _ = adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
			tplErr = fmt.Errorf("open template pool for river migrate: %w", err)
			return
		}
		if _, err := queue.MigrateRiver(ctx, pool); err != nil {
			pool.Close()
			_, _ = adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
			tplErr = fmt.Errorf("migrate river on template db: %w", err)
			return
		}
		pool.Close()
		tplName = name
	})
	return tplName, tplErr
}

// ApplyRepoMigrations applies packages/db/migrations/0000..0014*.sql in lexical order inside a transaction.
func ApplyRepoMigrations(ctx context.Context, databaseURL string) error {
	migDir, err := findMigrationsDir()
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(migDir)
	if err != nil {
		return fmt.Errorf("read migrations dir %s: %w", migDir, err)
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	if len(files) < 15 {
		return fmt.Errorf("expected at least 15 migration files in %s, found %d", migDir, len(files))
	}

	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		return fmt.Errorf("connect db for migrations: %w", err)
	}
	defer conn.Close(ctx)

	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS hongbi_migrations (name text PRIMARY KEY)"); err != nil {
		return err
	}
	for _, f := range files {
		raw, err := os.ReadFile(filepath.Join(migDir, f))
		if err != nil {
			return fmt.Errorf("read migration %s: %w", f, err)
		}
		if _, err := tx.Exec(ctx, string(raw)); err != nil {
			return fmt.Errorf("apply migration %s: %w", f, err)
		}
		name := strings.TrimSuffix(f, ".sql")
		if _, err := tx.Exec(ctx, "INSERT INTO hongbi_migrations(name) VALUES ($1) ON CONFLICT DO NOTHING", name); err != nil {
			return fmt.Errorf("record migration %s: %w", name, err)
		}
	}
	return tx.Commit(ctx)
}

func findMigrationsDir() (string, error) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		return "", fmt.Errorf("cannot locate testpg source file")
	}
	// backend-go/internal/testpg/testpg.go -> repo root -> packages/db/migrations
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", ".."))
	dir := filepath.Join(repoRoot, "packages", "db", "migrations")
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() {
		return "", fmt.Errorf("migrations directory not found at %s", dir)
	}
	return dir, nil
}

func replaceDatabaseName(rawURL, dbName string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	u.Path = "/" + dbName
	return u.String(), nil
}

func quoteIdent(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}
