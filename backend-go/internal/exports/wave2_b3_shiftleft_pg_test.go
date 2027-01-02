package exports_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B3_BatchZipZeroDerivedLeakMultiSourceAndPaperReadinessPG(t *testing.T) {
	f := newExportFixture(t)
	ctx := context.Background()
	f.seedUser("t-exp-b3", "teacher_exp_b3", "teacher", "TeacherPass!2026")
	f.seedUser("s-exp-b3", "student_exp_b3", "student", "StudentPass!2026")
	cT := f.loginAs("teacher_exp_b3", "TeacherPass!2026")
	cS := f.loginAs("student_exp_b3", "StudentPass!2026")

	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := f.pg.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}

	// 1. Paper export JSON projects poolStatus, sourcePage, and readiness (with blockers for unverified / conflicted items).
	now := time.Date(2026, 4, 21, 9, 0, 0, 0, time.UTC)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ('p-b3', 't-exp-b3', '诊断试卷', '数学', '[]'::jsonb, '[]'::jsonb, 2, 'done', 'upload', $1, $1)`, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, has_answer_conflict, stem_latex, answer_latex, analysis_latex, answer_source, rubric, created_at, updated_at) VALUES
		('q-b3-unv', 't-exp-b3', 'candidate', '数学', 'written', 10, true, '已知 f(x)=x^2', 'SECRET_Q1_ANS', 'SECRET_Q1_ANAL', 'ai_generated', '[{"id":"r1","step":"SECRET_Q1_RUBRIC","points":10}]'::jsonb, $1, $1),
		('q-b3-ver', 't-exp-b3', 'verified', '数学', 'written', 10, false, '已知 g(x)=2x+1', 'VERIFIED_Q2_ANS', 'VERIFIED_Q2_ANAL', 'teacher', '[{"id":"r2","step":"VERIFIED_Q2_RUBRIC","points":10}]'::jsonb, $1, $1)`, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, source_page, no, max_score, created_at, updated_at) VALUES
		('pi-b3-1', 'p-b3', 'q-b3-unv', 't-exp-b3', 0, 1, '1', 10, $1, $1),
		('pi-b3-2', 'p-b3', 'q-b3-ver', 't-exp-b3', 1, 2, '2', 10, $1, $1)`, now)

	rrPaperJSON := f.do(http.MethodGet, "/papers/p-b3/export?format=json", nil, cT)
	if rrPaperJSON.Code != http.StatusOK {
		t.Fatalf("GET paper export json: %d %s", rrPaperJSON.Code, rrPaperJSON.Body.String())
	}
	var exportedPaper exports.PaperExportJSON
	if err := json.Unmarshal(rrPaperJSON.Body.Bytes(), &exportedPaper); err != nil {
		t.Fatal(err)
	}
	if len(exportedPaper.Questions) != 2 {
		t.Fatalf("expected 2 paper questions, got %d", len(exportedPaper.Questions))
	}
	q1, q2 := exportedPaper.Questions[0], exportedPaper.Questions[1]
	if q1.PoolStatus != "candidate" || q1.SourcePage == nil || *q1.SourcePage != 1 || q1.Readiness == nil || q1.Readiness.CanAssemble || q1.Readiness.CanVerify {
		t.Fatalf("expected q1 poolStatus=candidate, sourcePage=1, readiness blocked, got %+v (readiness=%+v)", q1, q1.Readiness)
	}
	if q2.PoolStatus != "verified" || q2.SourcePage == nil || *q2.SourcePage != 2 || q2.Readiness == nil || !q2.Readiness.CanAssemble {
		t.Fatalf("expected q2 poolStatus=verified, sourcePage=2, readiness canAssemble=true, got %+v (readiness=%+v)", q2, q2.Readiness)
	}

	// 2. GET /api/batches/{id}/export-mistakes.zip strips StudentRecord.Comment & StudentRecord.StepScores on unverified AI questions while preserving verified ones!
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, published, show_answers, created_at)
		VALUES ('b-b3-zip', 't-exp-b3', 'p-b3', '防泄密巩固包批次', false, true, $1)`, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ('sub-b3-zip', 'b-b3-zip', '丁晨曦', '[]'::jsonb, 1, 'done', 4, 20, $1, $1)`, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, step_scores, updated_at) VALUES
		('qr-b3-1', 'sub-b3-zip', 'pi-b3-1', 'pi-b3-1', 'q-b3-unv', 0, '1', 1, '[1]'::jsonb, 'partial', 2, 10, 'ok', 'stu_ans_1', 'LEAKED_UNVERIFIED_COMMENT', '[{"step":"LEAKED_UNVERIFIED_STEP","score":2,"maxScore":10,"note":"LEAKED_STEP_NOTE"}]'::jsonb, $1),
		('qr-b3-2', 'sub-b3-zip', 'pi-b3-2', 'pi-b3-2', 'q-b3-ver', 1, '2', 1, '[1]'::jsonb, 'partial', 2, 10, 'ok', 'stu_ans_2', 'SAFE_VERIFIED_COMMENT', '[{"step":"SAFE_VERIFIED_STEP","score":2,"maxScore":10,"note":"SAFE_STEP_NOTE"}]'::jsonb, $1)`, now)

	rrZip := f.do(http.MethodGet, "/batches/b-b3-zip/export-mistakes.zip", nil, cT)
	if rrZip.Code != http.StatusOK {
		t.Fatalf("GET export-mistakes.zip: %d %s", rrZip.Code, rrZip.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(rrZip.Body.Bytes()), int64(rrZip.Body.Len()))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	var combinedEntries strings.Builder
	for _, zf := range zr.File {
		rc, oErr := zf.Open()
		if oErr != nil {
			t.Fatal(oErr)
		}
		raw, _ := io.ReadAll(rc)
		_ = rc.Close()
		combinedEntries.Write(raw)
	}
	zipContent := combinedEntries.String()
	for _, leaked := range []string{"SECRET_Q1_ANS", "SECRET_Q1_ANAL", "SECRET_Q1_RUBRIC", "LEAKED_UNVERIFIED_COMMENT", "LEAKED_UNVERIFIED_STEP", "LEAKED_STEP_NOTE"} {
		if strings.Contains(zipContent, leaked) {
			t.Fatalf("export-mistakes.zip leaked unverified AI field %q!", leaked)
		}
	}
	for _, expected := range []string{"stu_ans_1", "VERIFIED_Q2_ANS", "SAFE_VERIFIED_COMMENT", "SAFE_VERIFIED_STEP"} {
		if !strings.Contains(zipContent, expected) {
			t.Fatalf("export-mistakes.zip missing expected content %q!", expected)
		}
	}

	// 3. Multi-select source on GET & POST /api/student/mistakes/export
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-exp-b3', 't-exp-b3', '导出班', '334455', $1)`, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem-exp-b3', 'cls-exp-b3', 's-exp-b3', $1)`, now)
	for _, tc := range []struct{ id, date, src, stem string }{
		{"hw", "2026-04-01", "homework", "EXPORT_HW_ONLY_STEM"},
		{"et", "2026-04-02", "exit_ticket", "EXPORT_ET_ONLY_STEM"},
		{"ex", "2026-04-03", "exam", "EXPORT_EX_ONLY_STEM"},
	} {
		mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, created_at, updated_at)
			VALUES ($1, 't-exp-b3', 'verified', '数学', 'written', 5, $2, 'teacher', $3, $3)`, "qe-"+tc.id, tc.stem, now)
		mustExec(`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, assessment_date, assessment_source, created_at)
			VALUES ($1, 't-exp-b3', 'cls-exp-b3', $2, true, true, $3::text::date, $4, $5)`, "be-"+tc.id, "B-"+tc.id, tc.date, tc.src, now)
		mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at)
			VALUES ($1, $2, 's-exp-b3', '生', '[]'::jsonb, 'done', $3, $3)`, "se-"+tc.id, "be-"+tc.id, now)
		mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, verdict, score, max_score, status, student_answer_latex, updated_at)
			VALUES ($1, $2, $3, 0, '1', 'wrong', 0, 5, 'ok', 'wrong_ans', $4)`, "qre-"+tc.id, "se-"+tc.id, "qe-"+tc.id, now)
		mustExec(`INSERT INTO mistakes (id, owner_id, question_id, question_result_id, history_result_ids, attempt_count, title, stem_latex, student_wrong_latex, created_at, updated_at)
			VALUES ($1, 's-exp-b3', $2, $3, jsonb_build_array($3::text), 1, '错题', $4, 'wrong_ans', $5, $5)`, "mke-"+tc.id, "qe-"+tc.id, "qre-"+tc.id, tc.stem, now)
	}

	rrGetMS := f.do(http.MethodGet, "/student/mistakes/export?format=md&source=homework,exam", nil, cS)
	if rrGetMS.Code != http.StatusOK {
		t.Fatalf("GET student export multi-source: %d %s", rrGetMS.Code, rrGetMS.Body.String())
	}
	mdGet := rrGetMS.Body.String()
	if !strings.Contains(mdGet, "EXPORT_HW_ONLY_STEM") || !strings.Contains(mdGet, "EXPORT_EX_ONLY_STEM") || strings.Contains(mdGet, "EXPORT_ET_ONLY_STEM") {
		t.Fatalf("GET source=homework,exam mismatch:\n%s", mdGet)
	}

	rrPostMS := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "md",
		"source": "exit_ticket,exam",
	}, cS)
	if rrPostMS.Code != http.StatusOK {
		t.Fatalf("POST student export multi-source: %d %s", rrPostMS.Code, rrPostMS.Body.String())
	}
	mdPost := rrPostMS.Body.String()
	if !strings.Contains(mdPost, "EXPORT_ET_ONLY_STEM") || !strings.Contains(mdPost, "EXPORT_EX_ONLY_STEM") || strings.Contains(mdPost, "EXPORT_HW_ONLY_STEM") {
		t.Fatalf("POST source=exit_ticket,exam mismatch:\n%s", mdPost)
	}

	if rrBad := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{"format": "md", "source": "homework,invalid"}, cS); rrBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid POST multi-source, got %d", rrBad.Code)
	}
}
