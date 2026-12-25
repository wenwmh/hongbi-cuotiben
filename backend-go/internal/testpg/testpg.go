package testpg

import (
	"context"
	"fmt"
	"net/url"
	"os"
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
// embedded backend-go/internal/db/migrations (0000..0017+) + River migrations.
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

		pool, err := pgxpool.New(ctx, tplURL)
		if err != nil {
			_, _ = adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
			tplErr = fmt.Errorf("open template pool: %w", err)
			return
		}
		if _, err := db.RunMigrations(ctx, pool); err != nil {
			pool.Close()
			_, _ = adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
			tplErr = fmt.Errorf("apply embedded migrations on template db: %w", err)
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

// ApplyRepoMigrations applies all embedded SQL migrations to databaseURL.
func ApplyRepoMigrations(ctx context.Context, databaseURL string) error {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return fmt.Errorf("open db pool for migrations: %w", err)
	}
	defer pool.Close()
	_, err = db.RunMigrations(ctx, pool)
	return err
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
