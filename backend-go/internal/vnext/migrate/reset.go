package migrate

import (
	"context"
	"errors"
	"net/url"
	"os"
	"regexp"

	"github.com/jackc/pgx/v5"
)

var testDatabase = regexp.MustCompile(`^hongbi_vnext_test(_[0-9a-f]{8,32})?$`)
var errUnsafe = errors.New("reset requires an explicit loopback PostgreSQL URL for hongbi_vnext_test or hongbi_vnext_test_<hex>")

// ResetVNextSchema accepts only an explicit local test URL. In particular,
// neither query parameters nor libpq service defaults may redirect the reset.
func ResetVNextSchema(ctx context.Context, dsn string) error {
	if os.Getenv("HONGBI_ALLOW_DESTRUCTIVE_RESET") != "I_CONFIRM_TEST_DB_ONLY" {
		return errors.New("HONGBI_ALLOW_DESTRUCTIVE_RESET confirmation required")
	}
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") ||
		(u.RawQuery != "" && u.RawQuery != "sslmode=disable") || len(u.Path) < 2 || u.Fragment != "" ||
		(u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") || os.Getenv("PGSERVICE") != "" {
		return errUnsafe
	}
	db := u.Path[1:]
	if !testDatabase.MatchString(db) {
		return errUnsafe
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Database != db || cfg.Host != u.Hostname() {
		return errUnsafe
	}
	for _, fallback := range cfg.Fallbacks {
		if fallback.Host != cfg.Host {
			return errUnsafe
		}
	}
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		var actual string
		if err := tx.QueryRow(ctx, "SELECT pg_catalog.current_database()").Scan(&actual); err != nil {
			return err
		}
		if actual != db {
			return errUnsafe
		}
		return apply(ctx, tx, true)
	})
}
