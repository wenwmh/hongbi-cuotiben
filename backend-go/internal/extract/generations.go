package extract

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// Entries are a transactional outbox for all writers, including imports without
// a River job. River still maintains the legacy index used by rerank and old
// clients. This loop leases generation edits, backfill and abandoned work.
func (w *IndexVectorsWorker) RunGenerations(ctx context.Context) {
	for ctx.Err() == nil {
		found, err := w.IndexGeneration(ctx, "", "", "")
		if err != nil && ctx.Err() == nil {
			w.Logger.Warn("search generation work failed", "error", err)
		}
		if found && err == nil {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

type generationTask struct {
	generation, owner, corpus, space, hash, text string
	document                                     int64
	attempt                                      int
}

func (w *IndexVectorsWorker) IndexGeneration(ctx context.Context, owner, corpus, source string) (bool, error) {
	var task generationTask
	err := w.Pool.QueryRow(ctx, `WITH candidate AS (
 SELECT e.generation_id,e.document_id,d.owner_id,d.kind,g.space,d.normalized_text
 FROM search_generation_entries e JOIN search_documents d ON d.id=e.document_id AND d.input_hash=e.input_hash
 JOIN search_generations g ON g.id=e.generation_id AND g.corpus=d.kind AND g.owner_id=d.owner_id
 JOIN search_route_bindings r ON r.owner_id=d.owner_id AND r.corpus=d.kind
 WHERE e.attempts < 6 AND e.next_retry<=now() AND ($1='' OR (d.owner_id=$1 AND d.kind=$2 AND d.source_id=$3))
 AND g.id IN (r.active_generation_id,r.building_generation_id,r.previous_generation_id)
 ORDER BY e.next_retry,e.document_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED
)
UPDATE search_generation_entries e SET state='running',attempts=attempts+1,next_retry=now()+interval '2 minutes'
FROM candidate c WHERE e.generation_id=c.generation_id AND e.document_id=c.document_id
RETURNING e.generation_id,e.document_id,c.owner_id,c.kind,c.space,e.input_hash,c.normalized_text,e.attempts`, owner, corpus, source).
		Scan(&task.generation, &task.document, &task.owner, &task.corpus, &task.space, &task.hash, &task.text, &task.attempt)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	timeout, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	policy, err := agent.GenerationPolicy(timeout, w.Pool, w.Box, task.owner, task.space)
	if task.corpus == "mistakes" && policy.External != nil {
		err = agent.ErrEmbeddingConfig
	}
	var vec []float32
	if err == nil {
		vec, err = agent.GenerationVector(timeout, w.Gateway, w.PyTools, policy, task.text)
	}
	return true, pgx.BeginFunc(ctx, w.Pool, func(tx pgx.Tx) error {
		if err == nil {
			_, err = agent.GenerationPolicy(ctx, tx, w.Box, task.owner, task.space)
		}
		if err != nil {
			reason, retry := agent.EmbeddingFailure(err)
			_, updateErr := tx.Exec(ctx, `UPDATE search_generation_entries SET state='failed',error_code=$5,
 next_retry=CASE WHEN $6 AND attempts<6 THEN now()+make_interval(secs=>power(2,attempts)+random()) END
 WHERE generation_id=$1 AND document_id=$2 AND input_hash=$3 AND attempts=$4 AND state='running'`,
				task.generation, task.document, task.hash, task.attempt, reason, retry)
			return updateErr
		}
		// A changed document resets the lease and hash. Deleted/retired entries cascade.
		_, saveErr := tx.Exec(ctx, `WITH committed AS (
 UPDATE search_generation_entries SET state='ready',indexed_at=now(),error_code=NULL,next_retry=NULL
 WHERE generation_id=$1 AND document_id=$2 AND input_hash=$3 AND attempts=$4 AND state='running'
 RETURNING generation_id,document_id,input_hash)
 INSERT INTO search_generation_embeddings SELECT committed.*,$5::vector FROM committed
 ON CONFLICT(generation_id,document_id) DO UPDATE SET embedding=excluded.embedding,input_hash=excluded.input_hash`,
			task.generation, task.document, task.hash, task.attempt, pgvector.NewVector(vec))
		return saveErr
	})
}
