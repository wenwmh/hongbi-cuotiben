package grader_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func TestIssue98_And_99_FormalPaperStrictAndRecheckAuditPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, _ := seedUserAndSession(t, env, "t_i98_99", "teacher")
	provID := seedProvider(t, env, teacherID, false, "gpt-main")
	_, _ = env.pool.Exec(ctx, `UPDATE users SET prefs = $2::jsonb WHERE id = $1`,
		teacherID, `{"providerId":"`+provID+`"}`)

	// Formal paper with 1 question (5pt, 2 rubric steps: s1=2pt, s2=3pt)
	paperID, qID, slotID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		VALUES ($1,$2,'正式卷98','数学','[{"key":"orig/p.pdf","mime":"application/pdf","name":"p.pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','','library',$3,$3)`,
		paperID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	rubricJSON := `[{"id":"s1","step":"列式","points":2,"rule":""},{"id":"s2","step":"求解","points":3,"rule":""}]`
	_, err = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','written',5,'解方程','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'x=2','移项','official','none','auto','[]'::jsonb,$3::jsonb,'fp98',1,'解方程','',$4,$4)`,
		qID, teacherID, rubricJSON, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'1',5,$5,$5)`, slotID, paperID, qID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}

	batchID, subID := uuid.NewString(), uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, paper_id, provider_id, recheck_mode, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'批次98',$3,$4,'smart','','[]'::jsonb,'',$5)`,
		batchID, teacherID, paperID, provID, now)
	if err != nil {
		t.Fatal(err)
	}
	srcKey := "originals/sub/" + subID + "/p.jpg"
	_ = env.store.Put(ctx, srcKey, makeTinyJPEG(t, 128, 128))
	runID := uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'测试学生',$3::jsonb,0,'queued','',$4,$5,$5)`,
		subID, batchID, `[{"key":"`+srcKey+`","mime":"image/jpeg","name":"p.jpg","bytes":100}]`, runID, now)
	if err != nil {
		t.Fatal(err)
	}

	// Primary mock returns Q1 (4/5 partial, steps [2,2]) + hallucinated Q99 (10/10 correct)!
	// Recheck mock returns same total 4/5 partial, agreed=true, BUT swapped stepId scores [1,3]!
	worker := &grader.GradeSubmissionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				raw := map[string]any{
					"results": []map[string]any{
						{
							"question_no": "1", "page": 1, "pages": []int{1},
							"verdict": "partial", "score": 4.0, "max_score": 5.0,
							"student_answer_latex": "x=2", "student_steps": []string{"step1"},
							"step_scores": []map[string]any{
								{"stepId": "s1", "step": "列式", "score": 2.0, "maxScore": 2.0},
								{"stepId": "s2", "step": "求解", "score": 2.0, "maxScore": 3.0},
							},
							"comment": "主审4分",
						},
						{
							"question_no": "99", "page": 1, "pages": []int{1},
							"verdict": "correct", "score": 10.0, "max_score": 10.0,
							"student_answer_latex": "hallucinated", "comment": "幻觉题",
						},
					},
				}
				v, verr := req.Validate(raw)
				if verr != nil {
					return nil, verr
				}
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-main", CallID: "c1"}}, nil
			},
			RecheckAskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				raw := map[string]any{
					"reading": "x=-2", "agreed": true, "verdict": "partial", "score": 4.0, "max_score": 5.0,
					"step_scores": []map[string]any{
						{"stepId": "s1", "step": "列式", "score": 1.0, "maxScore": 2.0},
						{"stepId": "s2", "step": "求解", "score": 3.0, "maxScore": 3.0},
					},
					"issues": []string{}, "comment": "同为4分但步骤分布不同",
				}
				v, verr := req.Validate(raw)
				if verr != nil {
					return nil, verr
				}
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "critic", CallID: "rc1"}}, nil
			},
		},
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID, RunID: runID}); err != nil {
		t.Fatalf("RunSubmission failed: %v", err)
	}

	// Assert #98: totalScore == 4, maxScore == 5, only 1 question_result, Q99 NOT in mistakes, anomalies audited!
	var totalSc, maxSc float64
	var anomaliesRaw string
	var qrCnt, mistakeCnt int
	if err := env.pool.QueryRow(ctx, `SELECT total_score, max_score, COALESCE(grading_anomalies::text, '') FROM submissions WHERE id = $1`, subID).
		Scan(&totalSc, &maxSc, &anomaliesRaw); err != nil {
		t.Fatal(err)
	}
	if totalSc != 4 || maxSc != 5 {
		t.Fatalf("expected formal paper totalScore=4 maxScore=5 (Q99 excluded), got %g/%g", totalSc, maxSc)
	}
	if !strings.Contains(anomaliesRaw, "unknown_question_no") || !strings.Contains(anomaliesRaw, "99") {
		t.Fatalf("expected Q99 recorded in grading_anomalies, got %q", anomaliesRaw)
	}
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM question_results WHERE submission_id = $1`, subID).Scan(&qrCnt)
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1`, teacherID).Scan(&mistakeCnt)
	if qrCnt != 1 || mistakeCnt != 0 {
		t.Fatalf("expected 1 question_result and 0 premature mistakes while Q1 is needs_review (and Q99 excluded), got qr=%d mistakes=%d", qrCnt, mistakeCnt)
	}

	// Assert #99: stepId mismatch forced status='needs_review', recheck_status='disagreed', recheck_reason='rubric_step_mismatch'
	var qrStatus, rcStatus, rcReason string
	if err := env.pool.QueryRow(ctx,
		`SELECT status, COALESCE(recheck_status, ''), COALESCE(recheck_reason, '') FROM question_results WHERE submission_id = $1 AND question_no = '1'`,
		subID,
	).Scan(&qrStatus, &rcStatus, &rcReason); err != nil {
		t.Fatal(err)
	}
	if qrStatus != "needs_review" || rcStatus != "disagreed" || rcReason != "rubric_step_mismatch" {
		t.Fatalf("expected needs_review/disagreed/rubric_step_mismatch, got %q/%q/%q", qrStatus, rcStatus, rcReason)
	}

	var primary, reading string
	if err := env.pool.QueryRow(ctx, `SELECT review_evidence->>'primary', review_evidence->>'reading' FROM question_results WHERE submission_id=$1`, subID).Scan(&primary, &reading); err != nil || primary != "x=2" || reading != "x=-2" {
		t.Fatalf("dual reading not persisted: %q %q %v", primary, reading, err)
	}

	// Also verify recheck upstream error persists recheck_status='failed', recheck_reason='upstream_error'
	sub2 := uuid.NewString()
	run2 := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'学生二',$3::jsonb,0,'queued','',$4,$5,$5)`,
		sub2, batchID, `[{"key":"`+srcKey+`","mime":"image/jpeg","name":"p.jpg","bytes":100}]`, run2, now)
	worker.Deps.RecheckAskOverride = func(_ context.Context, _ agent.RunRequest) (*agent.RunResult, error) {
		return nil, errors.New("502 upstream gateway error secret-api-key-xyz")
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: sub2, BatchID: batchID, RunID: run2}); err != nil {
		t.Fatalf("RunSubmission(sub2) failed: %v", err)
	}
	_ = env.pool.QueryRow(ctx,
		`SELECT COALESCE(recheck_status, ''), COALESCE(recheck_reason, '') FROM question_results WHERE submission_id = $1 AND question_no = '1'`,
		sub2,
	).Scan(&rcStatus, &rcReason)
	if rcStatus != "failed" || rcReason != "upstream_error" {
		t.Fatalf("expected failed/upstream_error on recheck failure, got %q/%q", rcStatus, rcReason)
	}
}

func TestIssue108_BatchSummaryZeroPIILeakToMockProviderPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, teacherTok := seedUserAndSession(t, env, "t_i108", "teacher")
	studentID, _ := seedUserAndSession(t, env, "stu_secret_alpha", "student")
	provID := seedProvider(t, env, teacherID, false, "gpt-helper")
	_, _ = env.pool.Exec(ctx, `UPDATE users SET prefs = $2::jsonb WHERE id = $1`,
		teacherID, `{"providerId":"`+provID+`"}`)

	batchID, subID := uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'初三一班测试（联系人 admin@school.edu.cn）','','[]'::jsonb,'',$3)`, batchID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	realLabel := "王小明 wangxm@school.edu.cn"
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, progress_text, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,1,'done','批改完成',60,100,1,$5,$5)`,
		subID, batchID, studentID, realLabel, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_regions, part_results, comment, student_steps, step_scores, updated_at)
		VALUES ($1,$2,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','x=1','[]'::jsonb,'[]'::jsonb,'stu_secret_alpha (wangxm@school.edu.cn) 符号算错','[]'::jsonb,'[]'::jsonb,$3)`,
		uuid.NewString(), subID, now)
	if err != nil {
		t.Fatal(err)
	}

	var capturedPrompt string
	var logBuf bytes.Buffer
	origLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, nil)))
	defer slog.SetDefault(origLogger)

	askMock := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		capturedPrompt = req.SystemPrompt
		raw := map[string]any{
			"overview":          "学生1 计算基础需加强",
			"weakQuestions":     []map[string]any{{"questionNo": "1", "errorRate": 1.0, "issue": "符号错误", "advice": "加强移项训练"}},
			"attentionStudents": []map[string]any{{"label": "学生1", "reason": "学生1 得分偏低"}},
			"teachingAdvice":    []string{"课堂强调符号规范"},
		}
		v, verr := req.Validate(raw)
		if verr != nil {
			return nil, verr
		}
		return &agent.RunResult{Data: v}, nil
	}
	srv := newTestHTTPServer(t, env, askMock)
	h := srv.Handler()

	rec := doAuthedJSON(t, h, "POST", "/api/batches/"+batchID+"/summary", teacherTok, map[string]any{})
	if rec.Code != 200 {
		t.Fatalf("POST /api/batches/:id/summary = %d %s", rec.Code, rec.Body.String())
	}

	// Outbound prompt & logs MUST contain ZERO real student identifiers/emails!
	for _, secret := range []string{"stu_secret_alpha", "王小明", "wangxm@school.edu.cn", "admin@school.edu.cn"} {
		if strings.Contains(capturedPrompt, secret) {
			t.Fatalf("outbound LLM prompt leaked PII %q:\n%s", secret, capturedPrompt)
		}
		if strings.Contains(logBuf.String(), secret) {
			t.Fatalf("logs leaked PII %q:\n%s", secret, logBuf.String())
		}
	}
	if !strings.Contains(capturedPrompt, "学生1") {
		t.Fatalf("expected anonymized alias 学生1 in outbound prompt:\n%s", capturedPrompt)
	}

	// Local teacher response restores the real submission label!
	var out grader.BatchAISummary
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.AttentionStudents) != 1 || out.AttentionStudents[0].Label != realLabel {
		t.Fatalf("expected restored local label %q, got %+v", realLabel, out.AttentionStudents)
	}
}
