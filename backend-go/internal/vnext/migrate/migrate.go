// Package migrate manages a dedicated vNext database, independently of internal/db.
package migrate

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/schema"
)

type migration struct {
	Name   string
	Digest string
}

// RunMigrations applies the missing suffix of an exact, checksummed migration history.
func RunMigrations(ctx context.Context, pool *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		return apply(ctx, tx, false)
	})
}

func apply(ctx context.Context, tx pgx.Tx, reset bool) error {
	if _, err := tx.Exec(ctx, `
        SET LOCAL search_path = public;
        SELECT pg_catalog.pg_advisory_xact_lock(44221924)`); err != nil {
		return err
	}
	var legacy, managed, occupied bool
	err := tx.QueryRow(ctx, `SELECT
        to_regclass('public.hongbi_migrations') IS NOT NULL,
        to_regclass('public.hongbi_vnext_migrations') IS NOT NULL,
        EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace
                AND relkind IN ('r','p','v','m','f','S'))`).Scan(&legacy, &managed, &occupied)
	if err != nil {
		return err
	}
	if legacy || (occupied && !managed) {
		return errors.New("refusing legacy or unmanaged database")
	}
	files, err := schema.Files.ReadDir(".")
	if err != nil {
		return err
	}
	var history []migration
	if managed {
		rows, err := tx.Query(ctx, "SELECT name, digest FROM public.hongbi_vnext_migrations ORDER BY name")
		if err != nil {
			return err
		}
		history, err = pgx.CollectRows(rows, pgx.RowToStructByPos[migration])
		if err != nil {
			return err
		}
		if len(history) == 0 || len(history) > len(files) {
			return errors.New("empty or unknown vNext migration history")
		}
	}

	pending := make([]migration, len(files))
	scripts := make([]string, len(files))
	for i, file := range files {
		body, err := schema.Files.ReadFile(file.Name())
		if err != nil {
			return err
		}
		scripts[i] = string(body)
		pending[i] = migration{Name: file.Name(), Digest: fmt.Sprintf("%x", sha256.Sum256(body))}
		if i < len(history) && history[i] != pending[i] {
			return fmt.Errorf("unknown or altered vNext migration %q", history[i].Name)
		}
	}
	if reset && managed {
		if _, err := tx.Exec(ctx, "DROP SCHEMA public CASCADE; CREATE SCHEMA public AUTHORIZATION pg_database_owner"); err != nil {
			return err
		}
		history = nil
	}
	if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS public.hongbi_vnext_migrations (
        name text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	for i := len(history); i < len(files); i++ {
		if _, err := tx.Exec(ctx, scripts[i]); err != nil {
			return fmt.Errorf("apply %s: %w", pending[i].Name, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO public.hongbi_vnext_migrations(name,digest) VALUES ($1,$2)",
			pending[i].Name, pending[i].Digest); err != nil {
			return err
		}
	}
	return nil
}
