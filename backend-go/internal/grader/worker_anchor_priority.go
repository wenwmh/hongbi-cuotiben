package grader

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

const SolveAnchorYieldTimeout = 5 * time.Second

func shouldDeferAnchorToFullerSubmission(
	ctx context.Context,
	q *sqlcgen.Queries,
	batchID, submissionID string,
) (bool, error) {
	rows, err := q.ListAnchorPrioritySubmissions(ctx, batchID)
	if err != nil {
		return false, err
	}
	if len(rows) < 2 {
		return false, nil
	}
	counts := make(map[int]int, len(rows))
	currentPages := -1
	maxPeerPages := 0
	hasPendingPDF := false
	for _, row := range rows {
		// A PDF's file count tells us nothing about its rendered page count.
		if row.HasUnrenderedPDF {
			if row.ID != submissionID && row.Status != "done" {
				hasPendingPDF = true
			}
			continue
		}
		pages := int(row.PageCount)
		counts[pages]++
		if row.ID == submissionID {
			currentPages = pages
		} else {
			maxPeerPages = max(maxPeerPages, pages)
		}
	}
	if currentPages < 0 {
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
		return currentPages <= 1 || currentPages < preferredPages || maxPeerPages < currentPages, nil
	}
	if currentPages >= preferredPages {
		return false, nil
	}
	for _, row := range rows {
		if row.ID != submissionID && row.Status != "done" && int(row.PageCount) >= preferredPages {
			return true, nil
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
