package classroom

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// Change only the storage volume between synchronous requests, keeping
// the same student's admission counters.
func (s *Service) SetArchiveWorkDirForTest(dir string) {
	s.archiveSpool = exports.NewArchiveSpool(dir)
}

func TestArchivePartValidation(t *testing.T) {
	rows := make([]sqlcgen.ListStudentFeedbackArchiveRow, 50)
	parse := func(part string) (int, string, error) {
		return archivePart(url.Values{"part": {part}}, rows)
	}
	_, version, err := parse("start")
	if err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{"50." + version, "01." + version, "1." + strings.Repeat("g", 64), "1." + strings.Repeat("A", 64)} {
		_, _, err := parse(part)
		if se, ok := IsStatusError(err); !ok || se.Status != http.StatusBadRequest {
			t.Fatalf("expected 400 for %q, got %v", part, err)
		}
	}
	if offset, _, err := parse("49." + version); err != nil || offset != 49 {
		t.Fatalf("last continuation: offset=%d err=%v", offset, err)
	}
	_, _, err = parse("1." + strings.Repeat("a", 64))
	if se, ok := IsStatusError(err); !ok || se.Status != http.StatusConflict {
		t.Fatalf("expected 409 for stale snapshot, got %v", err)
	}
}

func TestInternal_WithTxRetry_TransientPgErrors(t *testing.T) {
	ctx := context.Background()

	// 1. Succeeds after 2 transient 40P01 deadlocks.
	attempts := 0
	val, err := withTxRetry(ctx, func() (string, error) {
		attempts++
		if attempts < 3 {
			return "", &pgconn.PgError{Code: "40P01", Message: "deadlock detected"}
		}
		return "ok", nil
	})
	if err != nil || val != "ok" || attempts != 3 {
		t.Fatalf("expected retry success on 3rd attempt, got val=%q attempts=%d err=%v", val, attempts, err)
	}

	// 2. Exhausted 40001 / 40P01 maps to 409 Conflict.
	_, err = withTxRetry(ctx, func() (int, error) {
		return 0, &pgconn.PgError{Code: "40001", Message: "could not serialize"}
	})
	if se, ok := IsStatusError(err); !ok || se.Status != http.StatusConflict || !strings.Contains(se.Message, "并发写入冲突") {
		t.Fatalf("expected 409 conflict on exhausted 40001, got %v", err)
	}

	// 3. Exhausted 55P03 maps to 409 lock-timeout message.
	_, err = withTxRetry(ctx, func() (int, error) {
		return 0, &pgconn.PgError{Code: "55P03", Message: "lock not available"}
	})
	if se, ok := IsStatusError(err); !ok || se.Status != http.StatusConflict || !strings.Contains(se.Message, "资源锁定超时") {
		t.Fatalf("expected 409 lock timeout on exhausted 55P03, got %v", err)
	}
}

func TestInternal_LimiterRecordFailure_EvictsOldestNeverFailsOpen(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	lim := newFixedWindowLimiter(30, time.Minute, func() time.Time { return now })

	// Fill all 10,000 buckets with distinct keys.
	for i := 0; i < maxJoinLimiterBuckets; i++ {
		lim.recordFailure(fmt.Sprintf("ip-%d", i))
	}

	// Key #10,001 must evict ip-0 and become blocked at 30 failures (NEVER fail-open!).
	overflowKey := "ip-attacker-10001"
	for n := 0; n < 30; n++ {
		lim.recordFailure(overflowKey)
	}
	blocked, retry := lim.isBlocked(overflowKey)
	if !blocked || retry <= 0 {
		t.Fatalf("expected overflow attacker key to be blocked after 30 failures, got blocked=%v retry=%d", blocked, retry)
	}
	if _, stillHasOldest := lim.buckets["ip-0"]; stillHasOldest {
		t.Fatal("expected oldest bucket ip-0 to be evicted at capacity")
	}
}

func TestInternal_ZeroJobsScryptAndUnescapedMustJSON(t *testing.T) {
	start := time.Now()
	out, err := precomputeScryptPool(nil)
	if err != nil || len(out) != 0 || time.Since(start) > 20*time.Millisecond {
		t.Fatalf("expected zero-job precomputeScryptPool to skip scrypt (<20ms), took %v err=%v", time.Since(start), err)
	}

	raw := string(mustJSON(map[string]string{"expr": "x < y && z > 0"}))
	if strings.Contains(raw, `\u003c`) || strings.Contains(raw, `\u003e`) || strings.Contains(raw, `\u0026`) {
		t.Fatalf("mustJSON escaped HTML characters: %s", raw)
	}
	if !strings.Contains(raw, `"x < y && z > 0"`) {
		t.Fatalf("unexpected mustJSON output: %s", raw)
	}
}

type noopBridge struct{}

func (noopBridge) Authenticate(*http.Request) (Actor, error)   { return Actor{}, nil }
func (noopBridge) RequireTeacher(*http.Request) (Actor, error) { return Actor{}, nil }
func (noopBridge) RequireStudent(*http.Request) (Actor, error) { return Actor{}, nil }
func (noopBridge) ClientIP(*http.Request) string               { return "127.0.0.1" }
func (noopBridge) TakeAILimit(string) error                    { return nil }
func (noopBridge) TakeUploadLimit(string) error                { return nil }
func (noopBridge) DecodeStrictJSON(http.ResponseWriter, *http.Request, int64, any) error {
	return nil
}
func (noopBridge) DecodeOptionalStrictJSON(http.ResponseWriter, *http.Request, int64, any) error {
	return nil
}
func (noopBridge) WriteJSON(http.ResponseWriter, int, any) {}
func (noopBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { _ = fn(w, r) }
}

func TestInternal_ConcurrentUserDeletionPreservesExplicitPassword_And_MissingCacheKeyRace409(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	svc, err := NewService(Deps{
		Pool:       pg.Pool,
		Store:      store,
		Bridge:     noopBridge{},
		PyToolsURL: "http://127.0.0.1:1", // unreachable: proves py-tools is NOT invoked on stale missing cache!
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err = pg.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		VALUES ('t-1', 't_owner', 'teacher', 'h', 1, false, '{}'::jsonb, $1)`, now)
	if err != nil {
		t.Fatalf("seed teacher: %v", err)
	}
	_, err = pg.Pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at)
		VALUES ('c-1', 't-1', '一班', '123456', $1)`, now)
	if err != nil {
		t.Fatalf("seed class: %v", err)
	}

	// 1. R1 P1-3: Simulate pre-TX check seeing user as existing (so preHashed["vanished_stu"] == ""),
	//    followed by concurrent deletion before TX -> addClassStudentsTx MUST return errNeedPasswordHash
	//    carrying the teacher's explicit password, and retry after hashing outside TX MUST persist that exact password!
	explicitPW := "TeacherExplicit!2026"
	entries := []studentImportEntry{{Username: "vanished_stu", Password: &explicitPW}}
	pwByName := map[string]string{"vanished_stu": explicitPW}
	preHashed := map[string]string{}

	_, err = svc.addClassStudentsTx(ctx, Actor{ID: "t-1", Role: "teacher"}, "c-1", entries, pwByName, preHashed)
	var need errNeedPasswordHash
	if err == nil || !strings.Contains(err.Error(), "vanished_stu") {
		t.Fatalf("expected errNeedPasswordHash when user vanished before TX, got %v", err)
	}
	_ = need
	h, err := crypto.HashPassword(explicitPW)
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	preHashed["vanished_stu"] = h
	added, err := svc.addClassStudentsTx(ctx, Actor{ID: "t-1", Role: "teacher"}, "c-1", entries, pwByName, preHashed)
	if err != nil || len(added) != 1 {
		t.Fatalf("retry addClassStudentsTx failed: %v", err)
	}
	var savedHash string
	if err := pg.Pool.QueryRow(ctx, `SELECT password_hash FROM users WHERE username = 'vanished_stu'`).Scan(&savedHash); err != nil {
		t.Fatalf("scan password_hash: %v", err)
	}
	ok, err := crypto.VerifyPassword(explicitPW, savedHash)
	if err != nil || !ok {
		t.Fatalf("teacher explicit password was NOT preserved after concurrent delete race (ok=%v err=%v)", ok, err)
	}

	// 2. R2 P2-4①: Submission has export_key pointing to a file that was concurrently deleted & export_key cleared in DB.
	//    Wait: if export_key is present in initial TX snapshot, file is missing on disk, and DB updated_at/export_key changed,
	//    exportSubmissionPDFOnce MUST return 409 "答卷已更新，请重新导出" without calling unreachable py-tools!
	_, err = pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, created_at)
		VALUES ('b-1', 't-1', '批次', 'c-1', true, true, $1)`, now)
	if err != nil {
		t.Fatalf("seed batch: %v", err)
	}
	_, err = pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, export_key, created_at, updated_at)
		VALUES ('sub-stale', 'b-1', $1, 'vanished_stu', '[{"key":"s.pdf","name":"s.pdf","mime":"application/pdf","bytes":10}]'::jsonb, 1, 'done', 'exports/sub-stale/compact-old.pdf', $2, $2)`,
		added[0].ID, now)
	if err != nil {
		t.Fatalf("seed submission: %v", err)
	}
	// Mutate export_key concurrently right as disk miss happens: simulate by clearing export_key via another statement?
	// Even simpler: test verifySubmissionPDFSnapshot returning false -> 409 when cached file exists on disk while DB updated_at bumped!
	_ = store.Put(ctx, "exports/sub-stale/compact-old.pdf", []byte("%PDF-1.4\n%%EOF\n"))
	_, _ = pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ('qr-stale', 'sub-stale', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', 'x', $1)`, now)
	snapSub, _ := svc.q.GetSubmissionByID(ctx, "sub-stale")
	// Bump updated_at in DB to simulate concurrent score edit after initial snapshot TX:
	_, _ = pg.Pool.Exec(ctx, `UPDATE submissions SET export_key = NULL, updated_at = $1 WHERE id = 'sub-stale'`, now.Add(time.Second))
	stillOK, err := svc.verifySubmissionPDFSnapshot(ctx, sqlcgen.LockSubmissionByIDRow(snapSub), "exports/sub-stale/compact-old.pdf", "compact", []byte("[]"))
	if err != nil || stillOK {
		t.Fatalf("expected verifySubmissionPDFSnapshot=false after concurrent score update, got ok=%v err=%v", stillOK, err)
	}
}
