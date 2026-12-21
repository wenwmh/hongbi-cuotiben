package db

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

var usernameRe = regexp.MustCompile(`^[a-z0-9_.-]{3,64}$`)

func utf16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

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
	pwUnits, pwValid := utf16Len(password)
	if !usernameRe.MatchString(uname) || !pwValid || pwUnits < 12 || pwUnits > 256 || len(password) > crypto.MaxPasswordBytes {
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
		CreatedAt:    time.Now().UTC().Truncate(time.Millisecond),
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
