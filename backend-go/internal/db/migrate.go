package db

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var embeddedMigrations embed.FS

// migrationAdvisoryLockKey matches legacy TS packages/db/src/migrate.ts (44221922)
// and stays distinct from River's migration lock key (44221923).
const migrationAdvisoryLockKey int64 = 44221922

type migrationFile struct {
	Name     string
	Filename string
	SQL      string
}

func loadEmbeddedMigrations() ([]migrationFile, error) {
	entries, err := fs.ReadDir(embeddedMigrations, "migrations")
	if err != nil {
		return nil, fmt.Errorf("read embedded migrations: %w", err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	if len(names) == 0 {
		return nil, fmt.Errorf("no embedded SQL migrations found")
	}

	files := make([]migrationFile, 0, len(names))
	for _, fn := range names {
		raw, err := embeddedMigrations.ReadFile("migrations/" + fn)
		if err != nil {
			return nil, fmt.Errorf("read embedded migration %s: %w", fn, err)
		}
		files = append(files, migrationFile{
			Name:     strings.TrimSuffix(fn, ".sql"),
			Filename: fn,
			SQL:      string(raw),
		})
	}
	return files, nil
}

// RunMigrations applies all pending embedded SQL migrations (0000..0017+) inside a single
// advisory-locked transaction, preserving 100% compatibility with existing hongbi_migrations rows.
// Returns the names of newly applied migrations in execution order.
func RunMigrations(ctx context.Context, pool *pgxpool.Pool) ([]string, error) {
	return runMigrationsUpTo(ctx, pool, "")
}

// runMigrationsUpTo applies pending embedded migrations whose name is <= maxName
// (or all migrations when maxName == ""). Used by upgrade regression tests.
func runMigrationsUpTo(ctx context.Context, pool *pgxpool.Pool, maxName string) ([]string, error) {
	files, err := loadEmbeddedMigrations()
	if err != nil {
		return nil, err
	}
	known := make(map[string]struct{}, len(files))
	for _, f := range files {
		known[f.Name] = struct{}{}
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, fmt.Errorf("begin migration tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Match legacy TS migrate.ts: disable pool statement/lock timeouts for DDL & backfill.
	if _, err := tx.Exec(ctx, "SET LOCAL lock_timeout = '0'; SET LOCAL statement_timeout = '0'"); err != nil {
		return nil, fmt.Errorf("configure migration timeouts: %w", err)
	}
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", migrationAdvisoryLockKey); err != nil {
		return nil, fmt.Errorf("acquire migration advisory lock: %w", err)
	}
	if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS hongbi_migrations (name text PRIMARY KEY)"); err != nil {
		return nil, fmt.Errorf("ensure hongbi_migrations table: %w", err)
	}

	rows, err := tx.Query(ctx, "SELECT name FROM hongbi_migrations")
	if err != nil {
		return nil, fmt.Errorf("query applied migrations: %w", err)
	}
	applied := make(map[string]struct{})
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan applied migration: %w", err)
		}
		if _, ok := known[name]; !ok {
			rows.Close()
			return nil, fmt.Errorf("database contains unknown migration %q; refusing to modify incompatible database", name)
		}
		applied[name] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("iterate applied migrations: %w", err)
	}
	rows.Close()

	var newlyApplied []string
	for _, f := range files {
		if maxName != "" && f.Name > maxName {
			break
		}
		if _, ok := applied[f.Name]; ok {
			continue
		}
		if _, err := tx.Exec(ctx, f.SQL); err != nil {
			return nil, fmt.Errorf("apply migration %s: %w", f.Name, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO hongbi_migrations(name) VALUES ($1)", f.Name); err != nil {
			return nil, fmt.Errorf("record migration %s: %w", f.Name, err)
		}
		newlyApplied = append(newlyApplied, f.Name)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit migration tx: %w", err)
	}
	return newlyApplied, nil
}
