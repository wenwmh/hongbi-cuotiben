package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// IndexVectorsWorker indexes snapshots without changing the business modification time.
type IndexVectorsWorker struct {
	river.WorkerDefaults[queue.IndexVectorsArgs]
	Pool    *pgxpool.Pool
	Box     *crypto.SecretBox
	PyTools *pytools.Client
	Gateway *agent.ModelGateway
	Logger  *slog.Logger
}

func (w *IndexVectorsWorker) Work(ctx context.Context, job *river.Job[queue.IndexVectorsArgs]) error {
	return w.runBatch(ctx, job.Args, job.JobRow != nil && job.Attempt > 1)
}

// RunArgs executes vector indexing directly (usable by River worker and tests).
func (w *IndexVectorsWorker) RunArgs(ctx context.Context, args queue.IndexVectorsArgs) error {
	return w.runBatch(ctx, args, false)
}

func (w *IndexVectorsWorker) runBatch(ctx context.Context, args queue.IndexVectorsArgs, redelivery bool) error {
	if w.Pool == nil {
		return fmt.Errorf("index_vectors worker pool not configured")
	}
	if len(args.QuestionIDs) == 0 && args.PaperID != "" {
		ids, err := sqlcgen.New(w.Pool).ListQuestionIDsForPaper(ctx, args.PaperID)
		if err != nil {
			return err
		}
		args.QuestionIDs = ids
	}
	var failures []error
	retry := false
	for _, batch := range []struct {
		corpus string
		ids    []string
	}{{"questions", args.QuestionIDs}, {"mistakes", args.MistakeIDs}} {
		seen := map[string]bool{}
		for _, id := range batch.ids {
			if err := ctx.Err(); err != nil {
				return err
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			again, err := w.indexOne(ctx, batch.corpus, id, args, redelivery)
			if err != nil {
				failures = append(failures, fmt.Errorf("%s %s: %w", batch.corpus, id, err))
				retry = retry || again
			}
		}
	}
	err := errors.Join(failures...)
	if err != nil && !retry {
		return river.JobCancel(err)
	}
	return err
}

type indexSnapshot struct {
	corpus, id, owner, revision string
	normalized, space, fp       string
	current                     bool
}

func (w *IndexVectorsWorker) snapshot(ctx context.Context, corpus, id string, force bool) (indexSnapshot, error) {
	row := indexSnapshot{corpus: corpus, id: id}
	var stem, previous string
	var err error
	if corpus == "mistakes" {
		err = w.Pool.QueryRow(ctx, `SELECT owner_id,xmin::text,stem_latex,normalized_text,embedding_space,embedding IS NOT NULL
   FROM mistakes WHERE id=$1`, id).Scan(&row.owner, &row.revision, &stem, &previous, &row.space, &row.current)
		row.normalized = previous
		if force || strings.TrimSpace(previous) == "" {
			row.normalized = agent.NormalizeLatexForSearch(stem, nil)
		}
	} else {
		var kind string
		var rawOpts, rawStructured, rawParts, rawKP []byte
		err = w.Pool.QueryRow(ctx, `SELECT owner_id,xmin::text,stem_latex,normalized_text,embedding_space,embedding IS NOT NULL,
   kind,options_json,structured_options,parts,knowledge_points,content_fingerprint FROM questions WHERE id=$1`, id).
			Scan(&row.owner, &row.revision, &stem, &previous, &row.space, &row.current, &kind, &rawOpts, &rawStructured, &rawParts, &rawKP, &row.fp)
		if err != nil {
			return row, err
		}
		opts, structured, parts := decodeStringSliceJSON(rawOpts), decodeStructuredOptsJSON(rawStructured), decodePartsJSON(rawParts)
		if row.fp == "" {
			row.fp = figures.ComputeQuestionFingerprint(kind, stem, structured, opts, parts)
		}
		pieces := append([]string{stem}, opts...)
		for _, o := range structured {
			pieces = append(pieces, o.ContentLatex)
		}
		for _, p := range parts {
			pieces = append(pieces, p.StemLatex)
			for _, o := range p.StructuredOptions {
				pieces = append(pieces, o.ContentLatex)
			}
		}
		row.normalized = agent.NormalizeLatexForSearch(strings.Join(pieces, " "), decodeStringSliceJSON(rawKP))
	}
	row.current = row.current && previous != "" && previous == row.normalized
	return row, err
}

var errSuperseded = errors.New("index snapshot superseded")

func (w *IndexVectorsWorker) indexOne(ctx context.Context, corpus, id string, args queue.IndexVectorsArgs, redelivery bool) (bool, error) {
	row, err := w.snapshot(ctx, corpus, id, args.Force)
	if db.IsNotFound(err) || (err == nil && args.OwnerID != "" && args.OwnerID != row.owner) {
		return false, nil
	}
	if err != nil {
		return true, err
	}
	policy, err := agent.ResolveModelPolicy(ctx, w.Pool, w.Box, row.owner)
	if err != nil && !errors.Is(err, agent.ErrEmbeddingConfig) {
		return true, err
	}
	if policy.Mode == "off" || args.BackfillSpace != nil && *args.BackfillSpace != policy.Space {
		return false, nil
	}
	ready := err == nil && row.current && row.space == policy.Space
	if redelivery || ready && (!args.Force || args.BackfillSpace != nil) {
		var target string
		var retryable bool
		lookupErr := w.Pool.QueryRow(ctx, `SELECT target_space,retryable FROM search_index_failures
		WHERE owner_id=$1 AND corpus=$2 AND source_id=$3`, row.owner, corpus, id).Scan(&target, &retryable)
		if lookupErr != nil && !db.IsNotFound(lookupErr) {
			return true, lookupErr
		}
		failed := lookupErr == nil && target == policy.Space
		if ready && !failed {
			if lookupErr == nil {
				// The owner switched back to an already populated space.
				if err := w.commitIndex(ctx, row, policy, nil, "", false); err != nil {
					return true, err
				}
			}
			return false, nil
		}
		// Mixed batches retry only transient failures for the current target.
		if redelivery && failed && !retryable {
			return false, errors.New("检索模型配置待修复")
		}
		if ready && !args.Force {
			return false, nil
		}
	}
	var vec []float32
	if err == nil {
		var actual string
		call, cancel := context.WithTimeout(ctx, 15*time.Second)
		vec, actual, err = agent.EmbedText(call, w.Gateway, w.PyTools, policy.External, policy.Mode, row.normalized)
		cancel()
		if err == nil && actual != policy.Space {
			err = agent.ErrEmbeddingModel
		}
	}
	reason, retry := "", false
	if err != nil {
		reason, retry = agent.EmbeddingFailure(err)
	}
	saveErr := w.commitIndex(ctx, row, policy, vec, reason, retry)
	if saveErr != nil {
		return true, saveErr
	}
	if reason != "" {
		return retry, errors.New(reason)
	}
	return false, nil
}

// xmin changes even on edits that preserve the stem and timestamp. Lock only
// after inference, then recheck the snapshot and the owner's current policy.
func (w *IndexVectorsWorker) commitIndex(ctx context.Context, row indexSnapshot, policy agent.ModelPolicy, vec []float32, reason string, retry bool) error {
	return pgx.BeginFunc(ctx, w.Pool, func(tx pgx.Tx) error {
		var revision string
		table := "questions"
		if row.corpus == "mistakes" {
			table = "mistakes"
		}
		err := tx.QueryRow(ctx, "SELECT xmin::text FROM "+table+" WHERE id=$1 AND owner_id=$2 FOR UPDATE", row.id, row.owner).Scan(&revision)
		if db.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if revision != row.revision {
			return errSuperseded
		}
		live, err := agent.ResolveModelPolicy(ctx, tx, w.Box, row.owner)
		if err != nil && !errors.Is(err, agent.ErrEmbeddingConfig) {
			return err
		}
		if live.Mode != policy.Mode || live.Space != policy.Space {
			return errSuperseded
		}
		if reason != "" {
			_, err = tx.Exec(ctx, `INSERT INTO search_index_failures (owner_id,corpus,source_id,target_space,reason,retryable)
   VALUES ($1,$2,$3,$4,$5,$6)
   ON CONFLICT(owner_id,corpus,source_id) DO UPDATE SET reason=EXCLUDED.reason,retryable=EXCLUDED.retryable,
    target_space=EXCLUDED.target_space,attempts=search_index_failures.attempts+1,failed_at=now(),retry_requested_at=NULL`,
				row.owner, row.corpus, row.id, policy.Space, reason, retry)
			return err
		}
		if vec == nil {
			_, err = tx.Exec(ctx, "DELETE FROM search_index_failures WHERE owner_id=$1 AND corpus=$2 AND source_id=$3 AND target_space<>$4", row.owner, row.corpus, row.id, policy.Space)
			return err
		}
		sql := "UPDATE " + table + " SET normalized_text=$4,embedding=$5,embedding_space=$6"
		args := []any{row.id, row.owner, row.revision, row.normalized, pgvector.NewVector(vec), policy.Space}
		if table == "questions" {
			sql += ",content_fingerprint=$7"
			args = append(args, row.fp)
		}
		tag, err := tx.Exec(ctx, sql+" WHERE id=$1 AND owner_id=$2 AND xmin::text=$3", args...)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errSuperseded
		}
		_, err = tx.Exec(ctx, "DELETE FROM search_index_failures WHERE owner_id=$1 AND corpus=$2 AND source_id=$3", row.owner, row.corpus, row.id)
		return err
	})
}

func decodeStructuredOptsJSON(raw []byte) []figures.StructuredOption {
	if len(raw) == 0 {
		return []figures.StructuredOption{}
	}
	var out []figures.StructuredOption
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []figures.StructuredOption{}
	}
	return out
}

func decodeStringSliceJSON(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func decodePartsJSON(raw []byte) []figures.QuestionPart {
	if len(raw) == 0 {
		return []figures.QuestionPart{}
	}
	var out []figures.QuestionPart
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []figures.QuestionPart{}
	}
	return out
}

func nextMonotonicTime(prevs ...time.Time) time.Time {
	now := time.Now().UTC().Truncate(time.Millisecond)
	var maxPrev time.Time
	for _, t := range prevs {
		tu := t.UTC().Truncate(time.Millisecond)
		if tu.After(maxPrev) {
			maxPrev = tu
		}
	}
	if !maxPrev.IsZero() && !now.After(maxPrev) {
		return maxPrev.Add(time.Millisecond)
	}
	return now
}
