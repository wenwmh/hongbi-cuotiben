package grader_test

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func seedRecheckSubmission(t *testing.T, env *pgTestEnv, owner, provider string, draft *grader.DraftStandard) queue.GradeSubmissionArgs {
	t.Helper()
	ctx := t.Context()
	batch, sub, run := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO batches
		(id,owner_id,title,provider_id,recheck_mode,solve_before_grade,draft_standard,created_at)
		VALUES ($1,$2,'分层复核',$3,'smart',false,$4,now())`, batch, owner, provider, draft)
	if err != nil {
		t.Fatal(err)
	}
	key := "originals/" + sub + "/p.jpg"
	if err := env.store.Put(ctx, key, makeTinyJPEG(t, 128, 128)); err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id,batch_id,label,source_files,status,grading_run_id,created_at,updated_at)
		VALUES ($1,$2,'分层测试',$3,'queued',$4,now(),now())`, sub, batch,
		[]map[string]any{{"name": "p.jpg", "key": key, "mime": "image/jpeg", "bytes": 100}}, run)
	if err != nil {
		t.Fatal(err)
	}
	return queue.GradeSubmissionArgs{SubmissionID: sub, BatchID: batch, RunID: run}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckTieringAndFailurePersistence(t *testing.T) {
	env := setupPGEnv(t)
	ctx := t.Context()
	owner, _ := seedUserAndSession(t, env, "tier_teacher", "teacher")
	provider := seedProvider(t, env, owner, false, "tier-primary")
	seedUserPrefs(t, env, owner, map[string]any{"providerId": provider})
	draft := grader.DraftStandard{Status: "ready"}
	var answers []map[string]any
	add := func(kind, standard, answer, verdict, comment string, score int, review bool) {
		no := strconv.Itoa(len(answers) + 1)
		draft.Questions = append(draft.Questions, grader.DraftStandardQuestion{
			No: no, Kind: kind, StemLatex: "题目" + no, AnswerLatex: standard, MaxScore: 4,
		})
		answers = append(answers, map[string]any{
			"question_no": no, "page": 1, "pages": []int{1}, "verdict": verdict, "score": score, "max_score": 4,
			"student_answer_latex": answer, "comment": comment, "needs_review": review,
		})
	}
	add("choice", "B", `$\mathrm{B}$`, "correct", "", 4, false)
	add("fill", "-12", "$−12$", "correct", "", 4, false)
	add("choice", "C", "", "blank", "未作答", 0, false)
	add("choice", "B", "B", "correct", "有涂改", 4, false)
	answers[3]["anchor_y"] = 150
	add("choice", "B", "B", "correct", "", 4, true)
	add("choice", "B", "A", "correct", "", 4, false)
	add("written", "2", "2", "correct", "", 4, false)
	add("fill", "12", "1 2", "correct", "", 4, false)
	add("written", "2", "1", "partial", "", 2, false)
	add("written", "2", "", "blank", "未作答", 0, false)
	// Unbound question in a partially standardized draft (std == nil).
	add("choice", "", "", "blank", "未作答", 0, false)
	draft.Questions = draft.Questions[:len(draft.Questions)-1]
	for len(answers) < 3+grader.MaxRecheckPerSubmission {
		add("choice", "D", "C", "wrong", "", 0, false)
	}
	// Bound questions come first. Keep both extras unbound so the blank
	// gets the last blind read and the anchored answer exceeds the budget.
	add("written", "42", "42", "correct", "", 4, false)
	draft.Questions = draft.Questions[:len(draft.Questions)-1]
	overBudgetNo := strconv.Itoa(len(answers))
	answers[len(answers)-1]["anchor_y"] = 850
	draft.Questions = append(draft.Questions, grader.DraftStandardQuestion{
		No: "99", Kind: "fill", StemLatex: "漏判题", AnswerLatex: "5", MaxScore: 4,
	})
	args := seedRecheckSubmission(t, env, owner, provider, &draft)
	var reads atomic.Int32
	worker := grader.GradeSubmissionWorker{Deps: &grader.WorkerDeps{
		Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			data, err := req.Validate(map[string]any{"results": answers})
			return &agent.RunResult{Data: data, Meta: agent.AIMeta{CallID: "primary", Model: "tier-primary", InputTokens: 130, CachedInputTokens: 40, OutputTokens: 20}}, err
		},
		RecheckAskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			n := reads.Add(1)
			req.OnMeta(agent.AIMeta{CallID: fmt.Sprintf("critic-%d", n), Model: "critic", InputTokens: 10, CachedInputTokens: 4, OutputTokens: 5})
			return nil, errors.New("upstream unavailable")
		},
	}}
	if err := worker.RunSubmission(ctx, args); err != nil {
		t.Fatal(err)
	}
	if reads.Load() != grader.MaxRecheckPerSubmission {
		t.Fatalf("blind reads=%d", reads.Load())
	}
	rows, err := env.pool.Query(ctx, `SELECT question_no, status, recheck_status, coalesce(recheck_reason,''), comment, answer_slice_key
		FROM question_results WHERE submission_id=$1 ORDER BY question_no::int`, args.SubmissionID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var count, overBudget int
	local := map[string]string{"1": "local_verified_choice", "2": "local_verified_fill", "3": "local_verified_blank"}
	for rows.Next() {
		var no, status, audit, reason, comment string
		var sliceKey *string
		if err := rows.Scan(&no, &status, &audit, &reason, &comment, &sliceKey); err != nil {
			t.Fatal(err)
		}
		count++
		if no == "99" {
			if status != "needs_review" || reason != "unlocated_missed" || comment != "AI 漏判本题，请人工核对" {
				t.Errorf("unexpected missed question: %s %s %s", status, reason, comment)
			}
			continue
		}
		if expected, ok := local[no]; ok {
			if status != "ok" || reason != expected || audit != "skipped" {
				t.Errorf("local question %s: %s %s %s %s", no, status, audit, reason, comment)
			}
			continue
		}
		if status != "needs_review" || comment == "" {
			t.Errorf("unsafe question %s: %s %s", no, status, comment)
		}
		if (no == "4" || no == overBudgetNo) && (sliceKey == nil || *sliceKey == "") {
			t.Errorf("correct question %s sent to review without an answer slice", no)
		}
		if no == overBudgetNo {
			if audit != "skipped" || reason != "budget_exceeded" {
				t.Errorf("expected budget skip for %s: %s %s", no, audit, reason)
			}
			overBudget++
		} else if audit != "failed" || reason != "upstream_error" {
			t.Errorf("unexpected audit %s %s %s", no, audit, reason)
		}
	}
	if rows.Err() != nil || count != len(answers)+1 || overBudget != 1 {
		t.Fatalf("rows=%d overBudget=%d err=%v", count, overBudget, rows.Err())
	}
	var grade, recheck, cached int
	if err := env.pool.QueryRow(ctx, `SELECT sum(input_tokens+output_tokens) FILTER (WHERE stage='grade'),
		sum(input_tokens+output_tokens) FILTER (WHERE stage='recheck'),sum(cached_input_tokens)
		FROM admin_ai_usage WHERE owner_id=$1`, owner).Scan(&grade, &recheck, &cached); err != nil || grade != 150 ||
		recheck != 15*grader.MaxRecheckPerSubmission || cached != 40+4*grader.MaxRecheckPerSubmission {
		t.Fatalf("grade=%d recheck=%d cached=%d err=%v", grade, recheck, cached, err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckFreeBlankAndSingleRegradeLedger(t *testing.T) {
	env := setupPGEnv(t)
	ctx := t.Context()
	owner, _ := seedUserAndSession(t, env, "free_teacher", "teacher")
	provider := seedProvider(t, env, owner, false, "free-primary")
	seedUserPrefs(t, env, owner, map[string]any{"providerId": provider})
	args := seedRecheckSubmission(t, env, owner, provider, nil)
	ask := func(callID string, fail bool) grader.AskFunc {
		return func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			meta := agent.AIMeta{CallID: callID, Model: "free-primary", InputTokens: 21, CachedInputTokens: 7, OutputTokens: 4}
			req.OnMeta(meta)
			if fail {
				return nil, errors.New("upstream unavailable")
			}
			data, err := req.Validate(map[string]any{"results": []map[string]any{{
				"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "blank", "score": 0,
				"max_score": 4, "student_answer_latex": "", "comment": "未作答", "needs_review": false,
			}}})
			return &agent.RunResult{Data: data, Meta: meta}, err
		}
	}
	deps := &grader.WorkerDeps{
		Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
		AskOverride: ask("initial", false), RecheckAskOverride: ask("blind", true),
	}
	worker := grader.GradeSubmissionWorker{Deps: deps}
	if err := worker.RunSubmission(ctx, args); err != nil {
		t.Fatal(err)
	}
	var id, status, audit string
	if err := env.pool.QueryRow(ctx, `SELECT id, status, recheck_status FROM question_results WHERE submission_id=$1`,
		args.SubmissionID).Scan(&id, &status, &audit); err != nil || status != "needs_review" || audit != "failed" {
		t.Fatalf("free blank: status=%s audit=%s err=%v", status, audit, err)
	}
	regrade := grader.RegradeQuestionWorker{Deps: deps}
	for _, attempt := range []struct {
		id   string
		fail bool
	}{{"retry-success", false}, {"retry-error", true}} {
		_, err := env.pool.Exec(ctx, `UPDATE question_results SET status='regrading',
			regrade_options=jsonb_build_object('requestId',$2::text) WHERE id=$1`, id, attempt.id)
		if err != nil {
			t.Fatal(err)
		}
		deps.AskOverride = ask(attempt.id, attempt.fail)
		err = regrade.RunRegrade(ctx, queue.RegradeQuestionArgs{ResultID: id, RequestID: attempt.id})
		if (err != nil) != attempt.fail {
			t.Fatalf("regrade %s: %v", attempt.id, err)
		}
	}
	if _, err := env.pool.Exec(ctx, `DELETE FROM submissions WHERE id=$1`, args.SubmissionID); err != nil {
		t.Fatal(err)
	}
	var count, cached int
	err := env.pool.QueryRow(ctx, `SELECT count(*), sum(cached_input_tokens) FROM ai_usage_events
		WHERE stage='grade' AND owner_id=$1 AND call_id IN ('retry-success','retry-error')`, owner).Scan(&count, &cached)
	if err != nil || count != 2 || cached != 14 {
		t.Fatalf("single regrade events=%d cached=%d err=%v", count, cached, err)
	}
}
