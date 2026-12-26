package grader

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func setupAnchorPriorityTest(t *testing.T) (*testpg.Harness, string) {
	t.Helper()
	pg := testpg.Open(t)
	ownerID := uuid.NewString()
	if _, err := pg.Pool.Exec(t.Context(),
		`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
		 VALUES ($1,'anchor-priority-teacher','teacher','hash','{}'::jsonb,now())`,
		ownerID,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	return pg, ownerID
}

func TestPGAnchorModePriorityAndShortTimeoutFallback(t *testing.T) {
	pg, ownerID := setupAnchorPriorityTest(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	w := &GradeSubmissionWorker{Deps: &WorkerDeps{Pool: pg.Pool, AnchorYieldTimeout: 2 * time.Second}}
	leaseDur := 5 * time.Minute

	batchID, subs := seedAnchorBatch(t, pg.Pool, ownerID, []int{2, 3, 3, 3})
	shortID, fullID := subs[0], subs[1]
	action, _, _, err := w.acquireOrWaitSolveLease(ctx, batchID, shortID, leaseDur, false)
	if err != nil {
		t.Fatalf("short acquire: %v", err)
	}
	if action != "yield" {
		t.Fatalf("2-page submission action=%q, want yield behind 3-page majority", action)
	}
	assertNoDraftStandard(t, pg.Pool, batchID)

	type waitResult struct {
		action string
		token  string
		err    error
	}
	shortDone := make(chan waitResult, 1)
	go func() {
		action, token, _, err := w.waitForPrioritizedSolveLease(ctx, batchID, shortID, leaseDur, 2*time.Second)
		shortDone <- waitResult{action: action, token: token, err: err}
	}()
	time.Sleep(20 * time.Millisecond)
	fullAction, fullToken, _, err := w.acquireOrWaitSolveLease(ctx, batchID, fullID, leaseDur, false)
	if err != nil {
		t.Fatalf("full acquire: %v", err)
	}
	if fullAction != "inline" || fullToken == "" {
		t.Fatalf("3-page submission action=%q token=%q, want inline anchor", fullAction, fullToken)
	}
	shortResult := <-shortDone
	if shortResult.err != nil || shortResult.action != "wait" || shortResult.token != fullToken {
		t.Fatalf("short wait result=%+v, want wait on token %q", shortResult, fullToken)
	}
	assertDraftSource(t, pg.Pool, batchID, fullID)

	// If no fuller worker reaches the anchor window, the short submission falls back instead of starving.
	batchFallback, fallbackSubs := seedAnchorBatch(t, pg.Pool, ownerID, []int{2, 3})
	fallbackShort := fallbackSubs[0]
	action, _, _, err = w.acquireOrWaitSolveLease(ctx, batchFallback, fallbackShort, leaseDur, false)
	if err != nil || action != "yield" {
		t.Fatalf("fallback precondition action=%q err=%v, want yield", action, err)
	}
	started := time.Now()
	action, token, _, err := w.waitForPrioritizedSolveLease(ctx, batchFallback, fallbackShort, leaseDur, 80*time.Millisecond)
	if err != nil {
		t.Fatalf("fallback acquire: %v", err)
	}
	if action != "inline" || token == "" || time.Since(started) < 40*time.Millisecond {
		t.Fatalf("fallback action=%q token=%q elapsed=%s, want bounded inline fallback", action, token, time.Since(started))
	}
	assertDraftSource(t, pg.Pool, batchFallback, fallbackShort)

	// A batch with only one 2-page submission anchors immediately.
	batchSingle, singleSubs := seedAnchorBatch(t, pg.Pool, ownerID, []int{2})
	singleAction, singleToken, _, err := w.acquireOrWaitSolveLease(ctx, batchSingle, singleSubs[0], leaseDur, false)
	if err != nil || singleAction != "inline" || singleToken == "" {
		t.Fatalf("single short batch action=%q token=%q err=%v, want immediate inline", singleAction, singleToken, err)
	}
	assertDraftSource(t, pg.Pool, batchSingle, singleSubs[0])
}

func TestPGAnchorUnrenderedPDF(t *testing.T) {
	pg, ownerID := setupAnchorPriorityTest(t)
	w := &GradeSubmissionWorker{Deps: &WorkerDeps{Pool: pg.Pool}}
	const leaseDur = 5 * time.Minute
	const yieldTimeout = 80 * time.Millisecond

	// The first submission is the JPG candidate. Each zero represents a PDF awaiting rendering.
	for _, tc := range []struct {
		name      string
		pages     []int
		pdfStatus string
		wantYield bool
	}{
		{"one JPG", []int{1, 0}, "queued", true},
		{"two JPGs", []int{2, 0}, "grading", true},
		{"one page even with a matching peer", []int{1, 1, 0}, "queued", true},
		{"only a shorter peer", []int{2, 1, 0}, "queued", true},
		{"PDFs cannot outvote the known mode", []int{2, 2, 3, 3, 3, 0, 0, 0, 0}, "queued", true},
		{"confirmed longer candidate", []int{3, 3, 1, 0}, "queued", false},
		{"finished PDF", []int{1, 0}, "done", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			batchID, subs := seedAnchorBatch(t, pg.Pool, ownerID, tc.pages)
			if _, err := pg.Pool.Exec(ctx,
				`UPDATE submissions SET source_files='[{"mime":"application/pdf"}]'::jsonb, status=$2
				 WHERE batch_id=$1 AND page_count=0`, batchID, tc.pdfStatus,
			); err != nil {
				t.Fatalf("seed PDF peers: %v", err)
			}

			candidate := subs[0]
			action, token, _, err := w.acquireOrWaitSolveLease(ctx, batchID, candidate, leaseDur, false)
			if tc.wantYield {
				if err != nil || action != "yield" || token != "" {
					t.Fatalf("initial lease action=%q token=%q err=%v, want yield", action, token, err)
				}
				assertNoDraftStandard(t, pg.Pool, batchID)
				started := time.Now()
				action, token, _, err = w.waitForPrioritizedSolveLease(ctx, batchID, candidate, leaseDur, yieldTimeout)
				if elapsed := time.Since(started); elapsed < yieldTimeout {
					t.Fatalf("acquired after %s, want at least %s", elapsed, yieldTimeout)
				}
			}
			if err != nil || action != "inline" || token == "" {
				t.Fatalf("lease action=%q token=%q err=%v, want inline anchor", action, token, err)
			}
			assertDraftSource(t, pg.Pool, batchID, candidate)
		})
	}
}

func seedAnchorBatch(
	t *testing.T,
	pool *pgxpool.Pool,
	ownerID string,
	pageCounts []int,
) (string, []string) {
	t.Helper()
	ctx := context.Background()
	batchID := uuid.NewString()
	if _, err := pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions,
		 published, show_answers, high_res, solve_before_grade, recheck_mode, created_at)
		 VALUES ($1,$2,'定锚优先级测试','','[]'::jsonb,'',false,false,false,true,'off',now())`,
		batchID, ownerID,
	); err != nil {
		t.Fatalf("insert batch: %v", err)
	}
	subIDs := make([]string, 0, len(pageCounts))
	for i, pages := range pageCounts {
		subID := uuid.NewString()
		files := make([]map[string]string, pages)
		for j := range files {
			files[j] = map[string]string{"mime": "image/jpeg"}
		}
		if _, err := pool.Exec(ctx,
			`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status,
			 progress_text, needs_review_count, created_at, updated_at)
			 VALUES ($1,$2,$3,$4,$5,'queued','',0,now(),now())`,
			subID, batchID, "答卷-"+uuid.NewString()[:6], files, pages,
		); err != nil {
			t.Fatalf("insert submission %d: %v", i, err)
		}
		subIDs = append(subIDs, subID)
	}
	return batchID, subIDs
}

func assertNoDraftStandard(t *testing.T, pool *pgxpool.Pool, batchID string) {
	t.Helper()
	var raw []byte
	if err := pool.QueryRow(context.Background(),
		`SELECT draft_standard FROM batches WHERE id=$1`, batchID,
	).Scan(&raw); err != nil {
		t.Fatalf("read draft standard: %v", err)
	}
	if len(raw) > 0 && string(raw) != "null" {
		t.Fatalf("short submission acquired anchor prematurely: %s", raw)
	}
}

func assertDraftSource(t *testing.T, pool *pgxpool.Pool, batchID, submissionID string) {
	t.Helper()
	batch, err := sqlcgen.New(pool).GetBatchByID(context.Background(), batchID)
	if err != nil {
		t.Fatalf("get batch: %v", err)
	}
	ds := ParseDraftStandard(batch.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SourceSubmissionID) != submissionID {
		t.Fatalf("draft standard source=%v status=%v, want %s solving", ds, ds, submissionID)
	}
}
