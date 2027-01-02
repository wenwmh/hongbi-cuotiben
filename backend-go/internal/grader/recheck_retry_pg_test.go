package grader_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckRetryAndReportRevisionPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := t.Context()
	owner, cookie := seedUserAndSession(t, env, "retry_teacher", "teacher")
	provider := seedProvider(t, env, owner, false, "retry-primary")
	seedUserPrefs(t, env, owner, map[string]any{"providerId": provider, "helperProviderId": provider})
	args := seedRecheckSubmission(t, env, owner, provider, nil)
	calls := 0
	deps := &grader.WorkerDeps{Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			calls++
			data, err := req.Validate(map[string]any{"results": []map[string]any{{
				"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4, "max_score": 4,
				"student_answer_latex": "x=9", "comment": "列式正确", "needs_review": false,
			}}})
			return &agent.RunResult{Data: data}, err
		},
		RecheckAskOverride: func(context.Context, agent.RunRequest) (*agent.RunResult, error) {
			return nil, context.DeadlineExceeded
		},
	}
	worker := grader.GradeSubmissionWorker{Deps: deps}
	if err := worker.RunSubmission(ctx, args); err != nil {
		t.Fatal(err)
	}
	summaryCalls := 0
	srv := newTestHTTPServer(t, env, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		summaryCalls++
		if summaryCalls == 1 {
			if _, err := env.pool.Exec(ctx, "UPDATE question_results SET comment='更新评语' WHERE submission_id=$1", args.SubmissionID); err != nil {
				return nil, err
			}
		}
		data, err := req.Validate(map[string]any{"overview": "掌握良好"})
		return &agent.RunResult{Data: data}, err
	})
	httpx.MountM3BRoutes(srv)
	defer httpx.CloseM3BHubs(srv)
	summary := "/api/batches/" + args.BatchID + "/summary"
	if rec := doAuthedJSON(t, srv.Handler(), "POST", summary, cookie, nil); rec.Code != 409 || summaryCalls != 0 {
		t.Fatal(rec.Code, rec.Body)
	}
	for _, want := range []string{`"queued":1`, `"queued":0`} {
		rec := doAuthedJSON(t, srv.Handler(), "POST", "/api/submissions/"+args.SubmissionID+"/recheck", cookie, nil)
		if rec.Code != 202 || !strings.Contains(rec.Body.String(), want) {
			t.Fatal(rec.Code, rec.Body)
		}
	}
	var raw []byte
	if err := env.pool.QueryRow(ctx, "SELECT args FROM river_job WHERE kind='regrade_question' AND args->>'submissionId'=$1", args.SubmissionID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var job queue.RegradeQuestionArgs
	if err := json.Unmarshal(raw, &job); err != nil {
		t.Fatal(err)
	}
	deps.RecheckAskOverride = func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		data, err := req.Validate(map[string]any{"reading": "x=9", "verdict": "correct", "score": 4, "max_score": 4, "comment": "正确", "issues": []string{}})
		return &agent.RunResult{Data: data}, err
	}
	retry := grader.RegradeQuestionWorker{Deps: deps}
	if err := retry.RunRegrade(ctx, job); err != nil {
		t.Fatal(err)
	}
	var status, audit, comment string
	if err := env.pool.QueryRow(ctx, "SELECT status,recheck_status,comment FROM question_results WHERE id=$1", job.ResultID).Scan(&status, &audit, &comment); err != nil || calls != 1 || status != "ok" || audit != "agreed" || comment != "列式正确" {
		t.Fatalf("retry %d %s %s %s %v", calls, status, audit, comment, err)
	}
	for _, want := range []int{409, 200} {
		rec := doAuthedJSON(t, srv.Handler(), "POST", summary, cookie, nil)
		if rec.Code != want {
			t.Fatal(rec.Code, rec.Body)
		}
		var current bool
		if err := env.pool.QueryRow(ctx, "SELECT ai_summary IS NOT NULL AND ai_summary_revision=input_revision FROM batches WHERE id=$1", args.BatchID).Scan(&current); err != nil || current != (want == 200) {
			t.Fatal(current, err)
		}
	}
}
