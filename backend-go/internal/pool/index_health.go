package pool

import (
	"errors"
	"net/http"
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
	BasicAvailable bool           `json:"basicAvailable"`
	SemanticTotal  int            `json:"semanticTotal"`
	SemanticReady  int            `json:"semanticReady"`
	Pending        int            `json:"pending"`
	Failed         int            `json:"failed"`
	Failures       []failureGroup `json:"failures"`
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

// Aggregate the live corpora, including documents that have never had a job.
// An admin sees only site totals and fixed failure categories.
func (s *Service) handleIndexHealth(w http.ResponseWriter, r *http.Request) error {
	if err := s.requireIndexAdmin(r); err != nil {
		return err
	}
	ctx := r.Context()
	rows, err := s.pool.Query(ctx, `WITH docs AS (
 SELECT owner_id,id,'questions' AS corpus,CASE WHEN embedding IS NOT NULL THEN embedding_space ELSE '' END AS space
 FROM questions WHERE pool_status<>'incomplete'
 UNION ALL
 SELECT owner_id,id,'mistakes',CASE WHEN embedding IS NOT NULL THEN embedding_space ELSE '' END FROM mistakes
 )
 SELECT d.owner_id,d.space,coalesce(f.reason,''),coalesce(f.retryable,false),count(*)
 FROM docs d JOIN users u ON u.id=d.owner_id AND NOT u.disabled
 LEFT JOIN search_index_failures f ON f.owner_id=d.owner_id AND f.corpus=d.corpus AND f.source_id=d.id
 GROUP BY 1,2,3,4 ORDER BY d.owner_id`)
	if err != nil {
		return err
	}
	type bucket struct {
		Owner, Space, Reason string
		Retryable            bool
		Count                int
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
		if b.Reason != "" {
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
	s.bridge.WriteJSON(w, http.StatusOK, report)
	return nil
}

func (s *Service) handleRetryIndex(w http.ResponseWriter, r *http.Request) error {
	if err := s.requireIndexAdmin(r); err != nil {
		return err
	}
	ctx := r.Context()
	queued := 0
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Claim and enqueue atomically. Failed attempts release the claim, and the
		// timeout lets an operator recover discarded jobs after worker termination.
		rows, err := tx.Query(ctx, `WITH selected AS (
   SELECT f.owner_id,f.corpus,f.source_id FROM search_index_failures f
   JOIN users u ON u.id=f.owner_id AND NOT u.disabled AND coalesce(u.prefs->>'embeddingMode','auto')<>'off'
   WHERE (retry_requested_at IS NULL OR retry_requested_at<now()-interval '15 minutes')
   AND ((corpus='questions' AND EXISTS(SELECT 1 FROM questions q WHERE q.id=f.source_id AND q.owner_id=f.owner_id AND q.pool_status<>'incomplete'))
   OR (corpus='mistakes' AND EXISTS(SELECT 1 FROM mistakes m WHERE m.id=f.source_id AND m.owner_id=f.owner_id)))
   ORDER BY f.owner_id,f.corpus,f.source_id FOR UPDATE OF f SKIP LOCKED
  )
  UPDATE search_index_failures SET retry_requested_at=now()
  FROM selected s WHERE search_index_failures.owner_id=s.owner_id AND search_index_failures.corpus=s.corpus AND search_index_failures.source_id=s.source_id
  RETURNING s.owner_id,s.corpus,s.source_id`)
		if err != nil {
			return err
		}
		type item struct{ Owner, Corpus, ID string }
		items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
		if err != nil {
			return err
		}
		for _, i := range items {
			args := queue.IndexVectorsArgs{OwnerID: i.Owner, Force: true}
			if i.Corpus == "questions" {
				args.QuestionIDs = []string{i.ID}
			} else {
				args.MistakeIDs = []string{i.ID}
			}
			if _, err := s.river.InsertTx(ctx, tx, args, nil); err != nil {
				return err
			}
			queued++
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusAccepted, map[string]int{"queued": queued})
	return nil
}
