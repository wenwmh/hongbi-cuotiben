package grader

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

const (
	SolveAnchorYieldTimeout = 5 * time.Second
	minHealthyAnchorBytes   = int64(4096)
	minHealthyAnchorDimPx   = 300
)

type anchorCandidateRow struct {
	ID               string
	Status           string
	PageCount        int
	HasUnrenderedPDF bool
	HasPageSet       bool
	MinFileBytes     int64
	MinDimPx         int
	ReadyAt          time.Time
}

func (c anchorCandidateRow) isRendered() bool {
	return c.HasPageSet || c.MinDimPx > 0
}

func (c anchorCandidateRow) isHealthySample() bool {
	if c.MinDimPx > 0 && c.MinDimPx < minHealthyAnchorDimPx {
		return false
	}
	if c.MinFileBytes > 0 && c.MinFileBytes < minHealthyAnchorBytes {
		return false
	}
	return true
}

func listAnchorCandidates(ctx context.Context, q *sqlcgen.Queries, batchID string) ([]anchorCandidateRow, error) {
	rows, err := q.DB().Query(ctx, `
		SELECT
			s.id,
			s.status,
			CASE
				WHEN s.page_count > 0 THEN s.page_count
				WHEN jsonb_typeof(s.source_files) = 'array' THEN jsonb_array_length(s.source_files)
				ELSE 0
			END::int AS page_count,
			(s.page_count = 0 AND jsonb_typeof(s.source_files) = 'array' AND EXISTS (
				SELECT 1 FROM jsonb_array_elements(s.source_files) e
				WHERE e->>'mime' = 'application/pdf'
			))::boolean AS has_unrendered_pdf,
			(s.rendered_page_set_id IS NOT NULL AND s.rendered_page_set_id <> '')::boolean AS has_page_set,
			coalesce((
				SELECT min((e->>'size')::bigint)
				FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.source_files) = 'array' THEN s.source_files ELSE '[]'::jsonb END) e
				WHERE (e->>'size') ~ '^[0-9]+$' AND (e->>'size')::bigint > 0
			), 0)::bigint AS min_file_bytes,
			coalesce((
				SELECT min(least(dp.width_px, dp.height_px))
				FROM document_pages dp
				WHERE dp.owner_type = 'submission'
				  AND dp.owner_id = s.id
				  AND dp.page_set_id = coalesce(nullif(s.rendered_page_set_id, ''), s.id)
			), 0)::int AS min_dim_px,
			coalesce((
				SELECT min(dp.created_at)
				FROM document_pages dp
				WHERE dp.owner_type = 'submission'
				  AND dp.owner_id = s.id
				  AND dp.page_set_id = coalesce(nullif(s.rendered_page_set_id, ''), s.id)
			), s.created_at) AS ready_at
		FROM submissions s
		WHERE s.batch_id = $1 AND s.status <> 'failed'
		ORDER BY s.created_at ASC, s.id COLLATE "C" ASC`, batchID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []anchorCandidateRow
	for rows.Next() {
		var r anchorCandidateRow
		if err := rows.Scan(
			&r.ID, &r.Status, &r.PageCount, &r.HasUnrenderedPDF,
			&r.HasPageSet, &r.MinFileBytes, &r.MinDimPx, &r.ReadyAt,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func shouldDeferAnchorToFullerSubmission(
	ctx context.Context,
	q *sqlcgen.Queries,
	batchID, submissionID string,
) (bool, error) {
	rows, err := listAnchorCandidates(ctx, q, batchID)
	if err != nil {
		return false, err
	}
	if len(rows) < 2 {
		return false, nil
	}
	counts := make(map[int]int, len(rows))
	var current *anchorCandidateRow
	maxPeerPages := 0
	hasPendingPDF := false
	for i := range rows {
		row := &rows[i]
		// A PDF's file count tells us nothing about its rendered page count.
		if row.HasUnrenderedPDF {
			if row.ID != submissionID && row.Status != "done" {
				hasPendingPDF = true
			}
			continue
		}
		counts[row.PageCount]++
		if row.ID == submissionID {
			current = row
		} else {
			maxPeerPages = max(maxPeerPages, row.PageCount)
		}
	}
	if current == nil {
		return false, nil
	}
	preferredPages, preferredCount := 0, 0
	for pages, freq := range counts {
		if freq > preferredCount || (freq == preferredCount && pages > preferredPages) {
			preferredPages, preferredCount = pages, freq
		}
	}
	if hasPendingPDF {
		// While a PDF renders, require a multi-page candidate at least as long
		// as the mode and another known submission at least as long as it.
		return current.PageCount <= 1 || current.PageCount < preferredPages || maxPeerPages < current.PageCount, nil
	}
	if current.PageCount < preferredPages {
		for _, row := range rows {
			if row.ID != submissionID && row.Status != "done" && row.PageCount >= preferredPages {
				return true, nil
			}
		}
		return false, nil
	}
	// Multi-sample clean selection: prefer a peer reaching mode page count with normal
	// file bytes/resolution, already rendered, and earliest ready.
	curHealthy := current.isHealthySample()
	curRendered := current.isRendered()
	for _, peer := range rows {
		if peer.ID == submissionID || peer.Status == "done" || peer.HasUnrenderedPDF || peer.PageCount < preferredPages {
			continue
		}
		peerHealthy := peer.isHealthySample()
		if !curHealthy && peerHealthy {
			return true, nil
		}
		if curHealthy && !peerHealthy {
			continue
		}
		peerRendered := peer.isRendered()
		if !curRendered && peerRendered {
			return true, nil
		}
		if curRendered && peerRendered && peer.Status == "grading" {
			if peer.ReadyAt.Before(current.ReadyAt) || (peer.ReadyAt.Equal(current.ReadyAt) && peer.ID < current.ID) {
				return true, nil
			}
		}
	}
	return false, nil
}

func (w *GradeSubmissionWorker) waitForPrioritizedSolveLease(
	ctx context.Context,
	batchID, submissionID string,
	leaseDur, yieldTimeout time.Duration,
) (string, string, sqlcgen.Batch, error) {
	if yieldTimeout <= 0 {
		yieldTimeout = SolveAnchorYieldTimeout
	}
	deadline := time.Now().Add(yieldTimeout)
	delay := 50 * time.Millisecond
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return w.acquireOrWaitSolveLease(ctx, batchID, submissionID, leaseDur, true)
		}
		timer := time.NewTimer(min(delay, remaining))
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", "", sqlcgen.Batch{}, ctx.Err()
		case <-timer.C:
		}
		action, token, batch, err := w.acquireOrWaitSolveLease(ctx, batchID, submissionID, leaseDur, false)
		if err != nil {
			return action, token, batch, err
		}
		if action != "yield" {
			return action, token, batch, nil
		}
		delay = min(250*time.Millisecond, delay*3/2)
	}
}
