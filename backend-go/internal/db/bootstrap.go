package db

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

var usernameRe = regexp.MustCompile(`^[a-z0-9_.-]{3,64}$`)

// EnsureBootstrapAdmin mirrors apps/api/src/bootstrap.ts:
// if no active admin exists, creates 'bootstrap-admin' from BOOTSTRAP_ADMIN_USERNAME/PASSWORD.
func EnsureBootstrapAdmin(ctx context.Context, pool *pgxpool.Pool, username, password string) error {
	q := sqlcgen.New(pool)
	count, err := q.CountActiveAdmins(ctx)
	if err != nil {
		return fmt.Errorf("check active admins: %w", err)
	}
	if count > 0 {
		return nil
	}
	if password == "" {
		return errors.New("no active administrator: set BOOTSTRAP_ADMIN_PASSWORD on first startup")
	}
	uname := strings.ToLower(strings.TrimSpace(username))
	if uname == "" {
		uname = "admin"
	}
	if !usernameRe.MatchString(uname) || len(password) < 12 || len(password) > 256 {
		return errors.New("invalid bootstrap admin configuration")
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return err
	}
	if count, err = q.CountActiveAdmins(ctx); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	err = q.InsertUserIfAbsent(ctx, sqlcgen.InsertUserIfAbsentParams{
		ID:           "bootstrap-admin",
		Username:     uname,
		Role:         "admin",
		PasswordHash: hash,
		AuthVersion:  1,
		Disabled:     false,
		Prefs:        []byte(`{"locale":"zh-CN"}`),
		CreatedAt:    time.Now().UTC(),
	})
	if err != nil {
		return fmt.Errorf("insert bootstrap admin: %w", err)
	}
	count, err = q.CountActiveAdmins(ctx)
	if err != nil {
		return err
	}
	if count == 0 {
		return errors.New("bootstrap administrator could not be created; recover it explicitly")
	}
	return nil
}
