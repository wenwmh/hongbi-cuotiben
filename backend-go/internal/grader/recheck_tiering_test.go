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
	add("choice", "B", "B", "correct", "", 4, true)
	add("choice", "B", "A", "correct", "", 4, false)
	add("written", "2", "2", "correct", "", 4, false)
	add("fill", "12", "1 2", "correct", "", 4, false)
	add("written", "2", "1", "partial", "", 2, false)
	for len(answers) < 3+grader.MaxRecheckPerSubmission+1 {
		add("choice", "D", "C", "wrong", "", 0, false)
	}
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
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: sub, BatchID: batch, RunID: run}); err != nil {
		t.Fatal(err)
	}
	if reads.Load() != grader.MaxRecheckPerSubmission {
		t.Fatalf("blind reads=%d", reads.Load())
	}
	rows, err := env.pool.Query(ctx, `SELECT question_no, status, recheck_status, coalesce(recheck_reason,''), comment
		FROM question_results WHERE submission_id=$1 ORDER BY question_no::int`, sub)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var count, overBudget int
	local := map[string]string{"1": "local_verified_choice", "2": "local_verified_fill", "3": "local_verified_blank"}
	for rows.Next() {
		var no, status, audit, reason, comment string
		if err := rows.Scan(&no, &status, &audit, &reason, &comment); err != nil {
			t.Fatal(err)
		}
		count++
		if expected, ok := local[no]; ok {
			if status != "ok" || reason != expected || audit != "skipped" {
				t.Errorf("local question %s: %s %s %s %s", no, status, audit, reason, comment)
			}
			continue
		}
		if status != "needs_review" || comment == "" {
			t.Errorf("unsafe question %s: %s %s", no, status, comment)
		}
		if audit == "skipped" && reason == "budget_exceeded" {
			overBudget++
		} else if audit != "failed" || reason != "upstream_error" {
			t.Errorf("unexpected audit %s %s %s", no, audit, reason)
		}
	}
	if rows.Err() != nil || count != len(answers) || overBudget != 1 {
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
