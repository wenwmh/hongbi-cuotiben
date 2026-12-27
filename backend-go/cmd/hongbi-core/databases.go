package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

const separateDB = "VNEXT_DATABASE_URL must point to a separate database (e.g. hongbi_vnext), not DATABASE_URL"

// Check both targets before allowing either migrator to write, even on empty databases.
func openDatabases(ctx context.Context, cfg *config.Config, tools *pytools.Client) (*pgxpool.Pool, *httpx.VNext, error) {
	if strings.TrimSpace(cfg.VNextDatabaseURL) == "" {
		return nil, nil, errors.New("VNEXT_DATABASE_URL is required: create a dedicated hongbi_vnext database")
	}
	next, err := pgxpool.ParseConfig(cfg.VNextDatabaseURL)
	if err != nil {
		return nil, nil, errors.New("invalid VNEXT_DATABASE_URL: check PostgreSQL connection string")
	}
	legacy, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, nil, errors.New("invalid DATABASE_URL: check PostgreSQL connection string")
	}
	legacyDSN, nextDSN := legacy.ConnConfig, next.ConnConfig
	if strings.EqualFold(legacyDSN.Host, nextDSN.Host) && legacyDSN.Port == nextDSN.Port && legacyDSN.Database == nextDSN.Database {
		return nil, nil, errors.New(separateDB)
	}

	pool, err := db.NewPool(ctx, db.PoolConfigFromConfig(cfg))
	if err != nil {
		return nil, nil, fmt.Errorf("init postgres pool: %w", err)
	}
	if err := checkDatabaseIdentity(ctx, pool, nextDSN); err != nil {
		pool.Close()
		return nil, nil, err
	}
	migrationCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	vnext, err := httpx.OpenVNext(migrationCtx, cfg, tools)
	if err != nil {
		pool.Close()
		return nil, nil, fmt.Errorf("VNEXT_DATABASE_URL: initialize vNext (check database ownership and migration history): %w", err)
	}
	if err := vnext.Ready(migrationCtx); err != nil {
		vnext.Close()
		pool.Close()
		return nil, nil, fmt.Errorf("VNEXT_DATABASE_URL: verify vNext schema after migration: %w", err)
	}
	return pool, vnext, nil
}

func checkDatabaseIdentity(ctx context.Context, legacy *pgxpool.Pool, next *pgx.ConnConfig) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := pgx.ConnectConfig(ctx, next)
	if err != nil {
		return fmt.Errorf("connect VNEXT_DATABASE_URL (check host, credentials and hongbi_vnext existence): %w", err)
	}
	defer conn.Close(ctx)

	// DNS aliases, proxies and socket paths can all reach the same PG cluster.
	const query = "SELECT pg_catalog.current_database(), system_identifier FROM pg_catalog.pg_control_system()"
	var legacyName, nextName string
	var legacyID, nextID int64
	if err := legacy.QueryRow(ctx, query).Scan(&legacyName, &legacyID); err != nil {
		return fmt.Errorf("verify DATABASE_URL identity (requires EXECUTE on pg_control_system()): %w", err)
	}
	if err := conn.QueryRow(ctx, query).Scan(&nextName, &nextID); err != nil {
		return fmt.Errorf("verify VNEXT_DATABASE_URL identity (requires EXECUTE on pg_control_system()): %w", err)
	}
	if legacyName == nextName && legacyID == nextID {
		return errors.New(separateDB + " (same current_database and system_identifier)")
	}
	return nil
}
