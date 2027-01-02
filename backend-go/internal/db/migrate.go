package db

import (
	"context"
	"crypto/sha256"
	"embed"
	"fmt"
	"io/fs"
	"log/slog"
	"regexp"
	"sort"
	"strconv"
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

// RunMigrationsUpTo applies pending embedded SQL migrations up to and including maxName.
func RunMigrationsUpTo(ctx context.Context, pool *pgxpool.Pool, maxName string) ([]string, error) {
	return runMigrationsUpTo(ctx, pool, maxName)
}

// runMigrationsUpTo applies pending embedded migrations whose name is <= maxName
// (or all migrations when maxName == ""). Used by upgrade regression tests.
func runMigrationsUpTo(ctx context.Context, pool *pgxpool.Pool, maxName string) ([]string, error) {
	files, err := loadEmbeddedMigrations()
	if err != nil {
		return nil, err
	}
	known := make(map[string]string, len(files))
	for _, f := range files {
		known[f.Name] = fmt.Sprintf("%x", sha256.Sum256([]byte(f.SQL)))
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

	if _, err := tx.Exec(ctx, "ALTER TABLE hongbi_migrations ADD COLUMN IF NOT EXISTS checksum text"); err != nil {
		return nil, fmt.Errorf("ensure migration checksums: %w", err)
	}
	maxVersion := migrationVersion(files[len(files)-1].Name)
	rows, err := tx.Query(ctx, "SELECT name, checksum FROM hongbi_migrations")
	if err != nil {
		return nil, fmt.Errorf("query applied migrations: %w", err)
	}
	applied := make(map[string]struct{})
	for rows.Next() {
		var name string
		var checksum *string
		if err := rows.Scan(&name, &checksum); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan applied migration: %w", err)
		}
		expected, ok := known[name]
		if !ok && migrationVersion(name) > maxVersion {
			slog.WarnContext(ctx, "database has a newer migration, continuing in additive rollback mode", "migration", name, "binary_max_version", maxVersion)
			continue
		}
		if !ok {
			rows.Close()
			return nil, fmt.Errorf("database contains unknown migration %q; refusing to modify incompatible database", name)
		}
		if checksum != nil && *checksum != expected {
			rows.Close()
			return nil, fmt.Errorf("migration checksum mismatch for %q", name)
		}
		applied[name] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("iterate applied migrations: %w", err)
	}
	rows.Close()

	// Legacy installations only recorded names. Establish a baseline once.
	if _, err := tx.Exec(ctx, `UPDATE hongbi_migrations m SET checksum=entry.value
 FROM jsonb_each_text($1::jsonb) entry WHERE m.name=entry.key AND m.checksum IS NULL`, known); err != nil {
		return nil, fmt.Errorf("record legacy migration checksums: %w", err)
	}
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
		if _, err := tx.Exec(ctx, "INSERT INTO hongbi_migrations(name,checksum) VALUES ($1,$2)", f.Name, known[f.Name]); err != nil {
			return nil, fmt.Errorf("record migration %s: %w", f.Name, err)
		}
		newlyApplied = append(newlyApplied, f.Name)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit migration tx: %w", err)
	}
	return newlyApplied, nil
}

var migrationName = regexp.MustCompile(`^([0-9]{4,})_[a-zA-Z0-9_]+$`)

func migrationVersion(name string) int {
	match := migrationName.FindStringSubmatch(name)
	if match == nil {
		return -1
	}
	version, err := strconv.Atoi(match[1])
	if err != nil {
		return -1
	}
	return version
}
