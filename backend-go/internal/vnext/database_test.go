package vnext_test

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/migrate"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != code {
		t.Fatalf("want SQLSTATE %s, got %v", code, err)
	}
}

type database struct {
	*pgxpool.Pool
	q   *sqlcgen.Queries
	dsn string
}

// The legacy testpg template already contains the production schema. Start
// with template0 instead and use the same CI admin URL and no-skip contract.
func emptyDatabase(t *testing.T) database {
	t.Helper()
	raw := os.Getenv("TEST_DATABASE_URL")
	if raw == "" {
		if os.Getenv("REQUIRE_PG_TESTS") == "1" {
			t.Fatal("TEST_DATABASE_URL is required")
		}
		t.Skip("TEST_DATABASE_URL is unset")
	}
	ctx := t.Context()
	u, err := url.Parse(raw)
	must(t, err)
	admin, err := pgx.Connect(ctx, raw)
	must(t, err)
	defer admin.Close(ctx)
	name := "hongbi_vnext_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	ident := pgx.Identifier{name}.Sanitize()
	_, err = admin.Exec(ctx, "CREATE DATABASE "+ident+" TEMPLATE template0")
	must(t, err)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		conn, err := pgx.Connect(cleanup, raw)
		must(t, err)
		defer conn.Close(cleanup)
		_, err = conn.Exec(cleanup, "DROP DATABASE "+ident+" WITH (FORCE)")
		must(t, err)
	})
	u.Path = "/" + name
	pool, err := pgxpool.New(ctx, u.String())
	must(t, err)
	t.Cleanup(pool.Close)
	return database{pool, sqlcgen.New(pool), u.String()}
}

func (d database) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	_, err := d.Exec(t.Context(), query, args...)
	must(t, err)
}

func (d database) rejects(t *testing.T, code, query string, args ...any) {
	t.Helper()
	_, err := d.Exec(t.Context(), query, args...)
	requireCode(t, err, code)
}

func (d database) count(t *testing.T, query string, want int) {
	t.Helper()
	var n int
	must(t, d.QueryRow(t.Context(), query).Scan(&n))
	if n != want {
		t.Fatalf("%s: got %d, want %d", query, n, want)
	}
}

func TestMigrationAndReset(t *testing.T) {
	d := emptyDatabase(t)
	ctx := t.Context()
	for range 2 {
		must(t, migrate.RunMigrations(ctx, d.Pool))
	}
	d.count(t, "SELECT count(*) FROM hongbi_vnext_migrations", 3)
	d.exec(t, "INSERT INTO tenants (tenant_id,name) VALUES ('test','test')")
	t.Setenv("HONGBI_ALLOW_DESTRUCTIVE_RESET", "")
	if migrate.ResetVNextSchema(ctx, d.dsn) == nil {
		t.Fatal("reset without confirmation")
	}
	d.count(t, "SELECT count(*) FROM tenants", 1)
	t.Setenv("HONGBI_ALLOW_DESTRUCTIVE_RESET", "I_CONFIRM_TEST_DB_ONLY")
	must(t, migrate.ResetVNextSchema(ctx, d.dsn))
	d.Reset()
	d.count(t, "SELECT count(*) FROM tenants", 0)
	d.count(t, "SELECT count(*) FROM hongbi_vnext_migrations", 3)
	d.exec(t, "INSERT INTO hongbi_vnext_migrations(name,digest) VALUES ('9999_future','?')")
	if migrate.RunMigrations(ctx, d.Pool) == nil || migrate.ResetVNextSchema(ctx, d.dsn) == nil {
		t.Fatal("unknown migration accepted")
	}
	d.count(t, "SELECT count(*) FROM hongbi_vnext_migrations", 4)
}

func TestRefuseLegacy(t *testing.T) {
	d := emptyDatabase(t)
	d.exec(t, "CREATE TABLE hongbi_migrations(name text)")
	t.Setenv("HONGBI_ALLOW_DESTRUCTIVE_RESET", "I_CONFIRM_TEST_DB_ONLY")
	if migrate.RunMigrations(t.Context(), d.Pool) == nil || migrate.ResetVNextSchema(t.Context(), d.dsn) == nil {
		t.Fatal("legacy database accepted")
	}
	d.count(t, "SELECT count(*) FROM hongbi_migrations", 0)
}

func TestUnsafeResetURLs(t *testing.T) {
	t.Setenv("HONGBI_ALLOW_DESTRUCTIVE_RESET", "I_CONFIRM_TEST_DB_ONLY")
	for _, dsn := range []string{
		"postgres://prod.hongbi.example/hongbi_vnext_test",
		"postgres://127.0.0.1/hongbi_vnext_test_prod",
		"postgres://127.0.0.1/production",
		"postgres://127.0.0.1/hongbi_vnext_test?host=prod",
		"postgres://127.0.0.1/hongbi_vnext_test?dbname=hongbi",
		"postgres://prod,127.0.0.1/hongbi_vnext_test",
		"host=prod dbname=hongbi_vnext_test",
		"postgres://127.0.0.1",
	} {
		err := migrate.ResetVNextSchema(t.Context(), dsn)
		if err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("did not reject %q before dialing: %v", dsn, err)
		}
	}
}

func setup(t *testing.T) database {
	t.Helper()
	d := emptyDatabase(t)
	must(t, migrate.RunMigrations(t.Context(), d.Pool))
	d.exec(t, `
        INSERT INTO tenants(tenant_id,name) VALUES ('t','test'),('other','other');
        INSERT INTO users(tenant_id,user_id,role,display_name)
          VALUES ('t','owner','teacher','teacher'),('t','s','student','same'),('t','s2','student','same');
        INSERT INTO authorization_scopes VALUES ('t','c','class','owner'),('t','offline','offline','owner');
        INSERT INTO classes(tenant_id,class_id,name) VALUES ('t','c','class');
        INSERT INTO memberships(tenant_id,class_id,user_id,role) VALUES ('t','c','s','student');
        INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on,is_current)
          VALUES ('t','term','school','quarter','q1','2026-01-01','2026-04-01',true);
        INSERT INTO taxonomy_nodes(tenant_id,node_id,scope_type,scope_id,subject,dimension,code,name)
          VALUES ('t','n','school','school','math','knowledge_point','n','node'),
                 ('t','m','school','school','math','knowledge_point','m','other'),
                 ('t','x','school','second','math','knowledge_point','x','other school'),
                 ('t','y','school','school','physics','knowledge_point','y','other subject');
    `)
	return d
}
