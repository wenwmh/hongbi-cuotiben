package pool

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type failureGroup struct {
	Reason    string `json:"reason"`
	Retryable bool   `json:"retryable"`
	Count     int    `json:"count"`
}

type indexHealth struct {
	Generations    []GenerationCoverage `json:"generations"`
	BasicAvailable bool                 `json:"basicAvailable"`
	SemanticTotal  int                  `json:"semanticTotal"`
	SemanticReady  int                  `json:"semanticReady"`
	Pending        int                  `json:"pending"`
	Failed         int                  `json:"failed"`
	Failures       []failureGroup       `json:"failures"`
}

func (s *Service) requireIndexAdmin(r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	if actor.Role != "admin" {
		return errForbidden("没有权限")
	}
	return nil
}

// Health and backfill must agree on which documents are searchable and
// which space is actually populated, including old rows with no space label.
const indexDocumentsSQL = `
 SELECT owner_id,id,'questions' AS corpus,CASE WHEN embedding IS NOT NULL THEN embedding_space ELSE '' END AS space
 FROM questions WHERE pool_status<>'incomplete'
 UNION ALL
 SELECT owner_id,id,'mistakes',CASE WHEN embedding IS NOT NULL THEN embedding_space ELSE '' END FROM mistakes`

// Aggregate the live corpora, including documents that have never had a job.
// Generation coverage is scoped by owner and contains no source content.
func (s *Service) handleIndexHealth(w http.ResponseWriter, r *http.Request) error {
	if err := s.requireIndexAdmin(r); err != nil {
		return err
	}
	ctx := r.Context()
	rows, err := s.pool.Query(ctx, `WITH docs AS (`+indexDocumentsSQL+`)
 SELECT d.owner_id,d.space,coalesce(f.target_space,''),coalesce(f.reason,''),coalesce(f.retryable,false),count(*)
 FROM docs d JOIN users u ON u.id=d.owner_id AND NOT u.disabled
 LEFT JOIN search_index_failures f ON f.owner_id=d.owner_id AND f.corpus=d.corpus AND f.source_id=d.id
 GROUP BY 1,2,3,4,5 ORDER BY d.owner_id`)
	if err != nil {
		return err
	}
	type bucket struct {
		Owner, Space, FailureSpace, Reason string
		Retryable                          bool
		Count                              int
	}
	buckets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[bucket])
	if err != nil {
		return err
	}
	report := indexHealth{Failures: []failureGroup{}}
	if err := s.pool.QueryRow(ctx, "SELECT to_regprocedure('similarity(text,text)') IS NOT NULL").Scan(&report.BasicAvailable); err != nil {
		return err
	}
	groups := map[failureGroup]int{}
	var policy agent.ModelPolicy
	var owner string
	for _, b := range buckets {
		if b.Owner != owner {
			owner = b.Owner
			policy, err = agent.ResolveModelPolicy(ctx, s.pool, s.box, owner)
			if err != nil && !errors.Is(err, agent.ErrEmbeddingConfig) {
				return err
			}
		}
		if policy.Mode == "off" {
			continue
		}
		semantic := policy.Space != agent.LocalEmbeddingSpace
		if semantic {
			report.SemanticTotal += b.Count
		}
		if b.Reason != "" && b.FailureSpace == policy.Space {
			groups[failureGroup{Reason: b.Reason, Retryable: b.Retryable}] += b.Count
			report.Failed += b.Count
		} else if b.Space == "" || b.Space != policy.Space {
			report.Pending += b.Count
		} else if semantic {
			report.SemanticReady += b.Count
		}
	}
	for group, count := range groups {
		group.Count = count
		report.Failures = append(report.Failures, group)
	}
	sort.Slice(report.Failures, func(i, j int) bool { return report.Failures[i].Reason < report.Failures[j].Reason })
	report.Generations, err = coverage(ctx, s.pool, "", "")
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, report)
	return nil
}

func (s *Service) handleRetryIndex(w http.ResponseWriter, r *http.Request) error {
	if err := s.requireIndexAdmin(r); err != nil {
		return err
	}
	ctx := r.Context()
	rows, err := s.pool.Query(ctx, `SELECT id FROM users u WHERE NOT disabled
 AND (EXISTS (SELECT 1 FROM questions WHERE owner_id=u.id AND pool_status<>'incomplete')
 OR EXISTS (SELECT 1 FROM mistakes WHERE owner_id=u.id)) ORDER BY id`)
	if err != nil {
		return err
	}
	owners, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	queued := 0
	for _, owner := range owners {
		var cursor indexItem
		for {
			var page []indexItem
			err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
				var err error
				page, err = s.enqueueIndexPage(ctx, tx, owner, cursor)
				return err
			})
			if err != nil {
				return err
			}
			queued += len(page)
			if len(page) < indexPageSize {
				break
			}
			cursor = page[len(page)-1]
		}
	}
	s.bridge.WriteJSON(w, http.StatusAccepted, map[string]int{"queued": queued})
	return nil
}

const (
	indexPageSize = 256
	indexJobSize  = 32
)

type indexItem struct{ Corpus, ID string }

// Commit each keyset page independently. Serialize concurrent clicks per owner,
// using live River jobs as claims so cancelled or discarded work is reclaimable.
func (s *Service) enqueueIndexPage(ctx context.Context, tx pgx.Tx, owner string, cursor indexItem) ([]indexItem, error) {
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('search-index:' || $1,0))", owner); err != nil {
		return nil, err
	}
	policy, err := agent.ResolveModelPolicy(ctx, tx, s.box, owner)
	if policy.Mode == "off" || errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil && !errors.Is(err, agent.ErrEmbeddingConfig) {
		return nil, err
	}
	rows, err := tx.Query(ctx, `WITH docs AS (`+indexDocumentsSQL+`), active AS MATERIALIZED (
 SELECT args FROM river_job WHERE kind='index_vectors' AND finalized_at IS NULL
 AND args->>'ownerId'=$1 AND args->>'backfillSpace'=$2
), claimed AS (
 SELECT 'questions' AS corpus,jsonb_array_elements_text(args->'questionIds') AS id FROM active
 UNION ALL
 SELECT 'mistakes',jsonb_array_elements_text(args->'mistakeIds') FROM active
), page AS (
 SELECT d.corpus,d.id FROM docs d
 LEFT JOIN search_index_failures f ON f.owner_id=$1 AND f.corpus=d.corpus AND f.source_id=d.id AND f.target_space=$2
 WHERE d.owner_id=$1 AND (d.corpus,d.id) > ($3,$4)
 AND (d.space='' OR d.space IS DISTINCT FROM $2 OR f.source_id IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM claimed c WHERE c.corpus=d.corpus AND c.id=d.id)
 ORDER BY d.corpus,d.id LIMIT $5
), requested AS (
 UPDATE search_index_failures f SET retry_requested_at=now()
 FROM page p WHERE f.owner_id=$1 AND f.target_space=$2 AND f.corpus=p.corpus AND f.source_id=p.id
)
SELECT corpus,id FROM page ORDER BY corpus,id`, owner, policy.Space, cursor.Corpus, cursor.ID, indexPageSize)
	if err != nil {
		return nil, err
	}
	page, err := pgx.CollectRows(rows, pgx.RowToStructByPos[indexItem])
	if err != nil {
		return nil, err
	}
	for batch := range slices.Chunk(page, indexJobSize) {
		args := queue.IndexVectorsArgs{OwnerID: owner, Force: true, BackfillSpace: &policy.Space}
		for _, item := range batch {
			if item.Corpus == "questions" {
				args.QuestionIDs = append(args.QuestionIDs, item.ID)
			} else {
				args.MistakeIDs = append(args.MistakeIDs, item.ID)
			}
		}
		if _, err := s.river.InsertTx(ctx, tx, args, nil); err != nil {
			return nil, err
		}
	}
	return page, nil
}
