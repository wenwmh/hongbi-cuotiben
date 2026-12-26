// Package service implements the isolated, manual vNext command boundary.
package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

var (
	ErrForbidden = errors.New("access denied")
	ErrConflict  = errors.New("stale version or conflicting command")
	ErrInvalid   = errors.New("invalid command")
	ErrNotFound  = errors.New("object not found")
)

type Actor struct{ Tenant, User string }
type Service struct{ pool *pgxpool.Pool }

func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

type Request struct {
	RequestID string `json:"request_id"`
}

type Receipt struct {
	ID       string `json:"id,omitempty"`
	Version  int32  `json:"version,omitempty"`
	Revision int64  `json:"input_revision,omitempty"`
	RunID    string `json:"run_id,omitempty"`
	CardID   string `json:"card_id,omitempty"`
	State    string `json:"state,omitempty"`
}

type command struct {
	context.Context
	Actor
	tx   pgx.Tx
	q    *db.Queries
	role string
	a    db.Assessment
	out  Receipt
}

func check(n int64, err error) error {
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrConflict
	}
	return nil
}

func domainError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "23505", "23P01", "40001", "40P01":
			return ErrConflict
		case "23502", "23503", "23514", "22003", "22P02":
			return ErrInvalid
		}
	}
	return err
}

// Retry the whole transaction, never an individual side effect.
func (s *Service) run(ctx context.Context, actor Actor, apply func(*command) error) (Receipt, error) {
	for attempt := 0; ; attempt++ {
		c := &command{Context: ctx, Actor: actor}
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			c.tx = tx
			c.q = db.New(tx)
			err := tx.QueryRow(ctx, `SELECT role FROM users WHERE tenant_id=$1 AND user_id=$2
                AND disabled_at IS NULL FOR SHARE`, actor.Tenant, actor.User).Scan(&c.role)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrForbidden
			}
			if err != nil {
				return err
			}
			return apply(c)
		})
		if err == nil {
			return c.out, nil
		}
		var pg *pgconn.PgError
		if attempt >= 2 || !errors.As(err, &pg) || (pg.Code != "40001" && pg.Code != "40P01") {
			return Receipt{}, domainError(err)
		}
	}
}

func (c *command) exec(sql string, args ...any) error {
	_, err := c.tx.Exec(c, sql, args...)
	return err
}

func (c *command) row(sql string, args ...any) pgx.Row {
	return c.tx.QueryRow(c, sql, args...)
}

func (c *command) teacher() error {
	if c.role != "teacher" && c.role != "admin" {
		return ErrForbidden
	}
	return nil
}

// Lock the authorization domain before taking the assessment root. Students
// never obtain teacher rights from a client-provided class or owner ID.
func (c *command) scope(id string) (string, error) {
	var owner, kind string
	err := c.row(`SELECT owner_id,kind FROM authorization_scopes
        WHERE tenant_id=$1 AND scope_id=$2 FOR SHARE`, c.Tenant, id).Scan(&owner, &kind)
	if err != nil {
		return "", err
	}
	if c.role != "student" && owner != c.User {
		return "", ErrForbidden
	}
	if kind == "class" {
		var active bool
		err = c.row(`SELECT archived_at IS NULL FROM classes WHERE tenant_id=$1 AND class_id=$2 FOR SHARE`,
			c.Tenant, id).Scan(&active)
		if err != nil {
			return "", err
		}
		if !active {
			return "", ErrForbidden
		}
		err = c.exec(`SELECT user_id FROM memberships WHERE tenant_id=$1 AND class_id=$2
            AND valid_from<=clock_timestamp() AND (valid_until IS NULL OR valid_until>clock_timestamp())
            ORDER BY user_id FOR SHARE`, c.Tenant, id)
	}
	return kind, err
}

func (c *command) root(id string, allowStudent bool) error {
	if !allowStudent && c.teacher() != nil {
		return ErrForbidden
	}
	var scope string
	if err := c.row("SELECT authorization_scope_id FROM assessments WHERE tenant_id=$1 AND assessment_id=$2",
		c.Tenant, id).Scan(&scope); err != nil {
		return err
	}
	if _, err := c.scope(scope); err != nil {
		return err
	}
	a, err := c.q.LockAssessment(c, db.LockAssessmentParams{TenantID: c.Tenant, AssessmentID: id})
	if err != nil {
		return err
	}
	if a.AuthorizationScopeID != scope || (c.role != "student" && a.OwnerID != c.User) {
		return ErrForbidden
	}
	c.a = a
	c.out.Revision = a.InputRevision
	return nil
}

// All assessment writers serialize at the root. Lock affected rows by level
// before triggers on a pointer change can touch the ledger.
func (c *command) lockChildren() error {
	for _, query := range []string{
		"SELECT participant_id FROM assessment_participants WHERE tenant_id=$1 AND assessment_id=$2 ORDER BY participant_id FOR UPDATE",
		"SELECT attempt_id FROM submissions WHERE tenant_id=$1 AND assessment_id=$2 AND lifecycle_state<>'superseded' ORDER BY attempt_id FOR UPDATE",
		"SELECT result_id FROM question_results WHERE tenant_id=$1 AND assessment_id=$2 ORDER BY result_id FOR UPDATE",
		"SELECT card_id FROM decision_cards WHERE tenant_id=$1 AND assessment_id=$2 AND state IN ('pending','deferred') ORDER BY card_id FOR UPDATE",
	} {
		if err := c.exec(query, c.Tenant, c.a.AssessmentID); err != nil {
			return err
		}
	}
	return nil
}

func (c *command) invalidate() error {
	rev, err := c.q.InvalidateReport(c, db.InvalidateReportParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID, InputRevision: c.a.InputRevision})
	if err == nil {
		c.a.InputRevision = rev
		c.out.Revision = rev
		c.a.ReportState = "dirty"
	}
	return err
}

func (s *Service) change(ctx context.Context, actor Actor, id, operation, request string, payload any, apply func(*command) error) (Receipt, error) {
	if strings.TrimSpace(request) == "" || len(request) > 128 {
		return Receipt{}, ErrInvalid
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return Receipt{}, err
	}
	hash := sha256.Sum256(encoded)
	return s.run(ctx, actor, func(c *command) error {
		if err := c.root(id, operation == "submit"); err != nil {
			return err
		}
		if c.role == "student" {
			if err := c.studentAccess(); err != nil {
				return err
			}
		}
		var previous, raw []byte
		err := c.row(`SELECT payload_hash,response FROM command_receipts
            WHERE tenant_id=$1 AND actor_id=$2 AND assessment_id=$3 AND operation=$4 AND request_id=$5`,
			actor.Tenant, actor.User, id, operation, request).Scan(&previous, &raw)
		if err == nil {
			if !bytes.Equal(previous, hash[:]) {
				return ErrConflict
			}
			return json.Unmarshal(raw, &c.out)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if c.a.CollectionState == "archived" {
			return ErrConflict
		}
		if err = c.lockChildren(); err != nil {
			return err
		}
		if err = apply(c); err != nil {
			return err
		}
		raw, err = json.Marshal(c.out)
		if err != nil {
			return err
		}
		return c.exec(`INSERT INTO command_receipts(tenant_id,actor_id,assessment_id,operation,request_id,payload_hash,response)
            VALUES ($1,$2,$3,$4,$5,$6,$7)`, actor.Tenant, actor.User, id, operation, request, hash[:], raw)
	})
}

func checkTag(tag pgconn.CommandTag, err error) error {
	return check(tag.RowsAffected(), err)
}
