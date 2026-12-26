package aiengine

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

//go:embed kernel.sql
var schema string

var (
	ErrBudget      = errors.New("AI call budget exhausted")
	ErrUnavailable = errors.New("verified image channel unavailable")
	ErrInvalid     = service.ErrInvalid
	ErrStale       = service.ErrConflict
	ErrEvidence    = errors.New("incomplete or invalid evidence")
	ErrReview      = errors.New("review receipt required")
)

type Limits struct{ Batch, Question, Task int }
type Config struct {
	Tools             *pytools.Client
	Generator, Critic Model
	ResolveModel      func(context.Context, string, string) Model
	Limits            Limits
	// Supplied by the embedding process, stable across worker restarts.
	ReviewKey []byte
	// Disabled by default. Only explicitly qualified kinds can bypass teacher signoff.
	AutoKinds []string
}
type Engine struct {
	pool   *pgxpool.Pool
	domain *service.Service
	cfg    Config
}

// Open installs the isolated companion tables once, under the vNext migration
// lock. Never adopt a legacy/unmanaged database or silently change an install.
func Open(ctx context.Context, pool *pgxpool.Pool, cfg Config) (*Engine, error) {
	if len(cfg.ReviewKey) < 32 || pool == nil {
		return nil, ErrInvalid
	}
	if cfg.Limits == (Limits{}) {
		cfg.Limits = Limits{Batch: 2000, Question: 120, Task: 24}
	}
	if cfg.Limits.Batch < 1 || cfg.Limits.Question < 1 || cfg.Limits.Task < 1 {
		return nil, ErrInvalid
	}
	cfg.ReviewKey = append([]byte(nil), cfg.ReviewKey...)
	cfg.AutoKinds = append([]string(nil), cfg.AutoKinds...)
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `SET LOCAL search_path=public; SELECT pg_advisory_xact_lock(44221924)`)
		if err != nil {
			return err
		}
		var ok bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM hongbi_vnext_migrations WHERE name='0002_domain_commands.sql')
    AND to_regclass('hongbi_migrations') IS NULL`).Scan(&ok)
		if err != nil {
			return err
		}
		if !ok {
			return ErrInvalid
		}
		if _, err = tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS ai_schema(version integer PRIMARY KEY,digest text NOT NULL)"); err != nil {
			return err
		}
		var actual string
		err = tx.QueryRow(ctx, "SELECT digest FROM ai_schema WHERE version=1").Scan(&actual)
		if errors.Is(err, pgx.ErrNoRows) {
			if _, err = tx.Exec(ctx, schema); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "INSERT INTO ai_schema VALUES(1,$1)", digest([]byte(schema)))
			actual = digest([]byte(schema))
		}
		if err != nil {
			return err
		}
		if actual != digest([]byte(schema)) {
			return ErrStale
		}
		// Keep completed drafts as immutable evidence across subsequent redraws.
		_, err = tx.Exec(ctx, `ALTER TABLE ai_drafts DROP CONSTRAINT IF EXISTS ai_drafts_tenant_id_question_id_key;
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_draft ON ai_drafts(tenant_id,question_id) WHERE published_id IS NULL`)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &Engine{pool: pool, domain: service.New(pool), cfg: cfg}, nil
}
func digest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }
func hash(v ...any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	} // internal, JSON-only value types
	return digest(b)
}

type task struct {
	*Engine
	actor                      service.Actor
	batch, question, id, lease string
	interrupted                bool
}

func (e *Engine) task(a service.Actor, batch, question, id string) *task {
	return &task{Engine: e, actor: a, batch: hash("batch", batch), question: hash("question", batch, question), id: id, lease: uuid.NewString()}
}

// claim and finish run inside the short domain transactions. Lease takeovers
// cannot replay a started step, including a call with an unknown billing outcome.
func (t *task) claim(ctx context.Context, tx pgx.Tx, fp string, out any) (bool, error) {
	tag, err := tx.Exec(ctx, `INSERT INTO ai_jobs(tenant_id,job,fingerprint,lease,expires)
 VALUES($1,$2,$3,$4,clock_timestamp()+interval '10 minutes')
 ON CONFLICT(tenant_id,job) DO UPDATE SET lease=excluded.lease,expires=excluded.expires
 WHERE ai_jobs.expires<=clock_timestamp() AND ai_jobs.result IS NULL AND ai_jobs.fingerprint=$3`,
		t.actor.Tenant, t.id, fp, t.lease)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 1 {
		// Never repeat a call after a worker disappeared. Hand the unfinished
		// work to a teacher, including when a provider may already have billed.
		if _, err = tx.Exec(ctx, `UPDATE ai_calls SET state='unknown'
    WHERE tenant_id=$1 AND job=$2 AND state='started'`, t.actor.Tenant, t.id); err != nil {
			return false, err
		}
		err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM ai_calls WHERE tenant_id=$1 AND job=$2)", t.actor.Tenant, t.id).Scan(&t.interrupted)
		return false, err
	}
	var result []byte
	err = tx.QueryRow(ctx, `SELECT result FROM ai_jobs WHERE tenant_id=$1 AND job=$2 AND fingerprint=$3`, t.actor.Tenant, t.id, fp).Scan(&result)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && result == nil {
		return false, ErrStale
	}
	if err != nil {
		return false, err
	}
	return true, json.Unmarshal(result, out)
}

func (t *task) finish(ctx context.Context, tx pgx.Tx, out any) error {
	b, err := json.Marshal(out)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE ai_jobs SET result=$4 WHERE tenant_id=$1 AND job=$2 AND lease=$3
 AND result IS NULL AND expires>clock_timestamp()`, t.actor.Tenant, t.id, t.lease, b)
	if err == nil && tag.RowsAffected() != 1 {
		return ErrStale
	}
	return err
}

// Charge before dispatch. Every level is locked in the same order. Failed
// reservations roll back all counters; timeouts never refund an upstream call.
func (t *task) reserve(ctx context.Context, step, tool, input string) error {
	return pgx.BeginFunc(ctx, t.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO ai_calls(tenant_id,job,step,lease,tool,input_digest,state)
    SELECT tenant_id,job,$4,lease,$5,$6,'started' FROM ai_jobs
    WHERE tenant_id=$1 AND job=$2 AND lease=$3 AND result IS NULL AND expires>clock_timestamp()
    ON CONFLICT DO NOTHING`, t.actor.Tenant, t.id, t.lease, step, tool, input)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrStale
		}
		limits := t.cfg.Limits
		for _, level := range []struct {
			key string
			max int
		}{{t.batch, limits.Batch}, {t.question, limits.Question}, {t.id, limits.Task}} {
			tag, err = tx.Exec(ctx, `INSERT INTO ai_budget VALUES($1,$2,1) ON CONFLICT(tenant_id,scope)
     DO UPDATE SET used=ai_budget.used+1 WHERE ai_budget.used<$3`, t.actor.Tenant, level.key, level.max)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return ErrBudget
			}
		}
		return nil
	})
}

func (t *task) call(ctx context.Context, step, tool, input string, fn func(context.Context) (string, int64, error)) error {
	if err := t.reserve(ctx, step, tool, input); err != nil {
		return err
	}
	bounded, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	output, tokens, err := fn(bounded)
	state := "done"
	switch {
	case bounded.Err() != nil:
		err = bounded.Err()
		state = "unknown"
		if errors.Is(err, context.Canceled) {
			state = "cancelled"
		}
	case err != nil:
		state = "failed"
		if errors.Is(err, context.DeadlineExceeded) {
			state = "unknown"
		}
	}
	cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer stop()
	tag, dbErr := t.pool.Exec(cleanup, `UPDATE ai_calls c SET state=$5,output_digest=$6,tokens=$7 FROM ai_jobs j
  WHERE (c.tenant_id,c.job,c.lease)=(j.tenant_id,j.job,j.lease) AND c.tenant_id=$1 AND c.job=$2
  AND c.lease=$3 AND step=$4 AND state='started' AND j.expires>clock_timestamp() AND j.result IS NULL`,
		t.actor.Tenant, t.id, t.lease, step, state, output, tokens)
	if dbErr != nil {
		return dbErr
	}
	if tag.RowsAffected() != 1 {
		return ErrStale
	}
	return err
}
