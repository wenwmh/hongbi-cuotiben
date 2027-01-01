package classroom_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave3_UnverifiedAIParts_UnpublishedFilter_And_AssignmentAssessmentDefaultsPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	// 2027-01-01 20:30:00 UTC == 2027-01-02 04:30:00 CST (+08:00) -> CST date MUST be 2027-01-02!
	t0 := time.Date(2027, 1, 1, 20, 30, 0, 0, time.UTC)
	f.setClock(t0)

	f.seedUser("t-w3", "teacher_w3", "teacher", "TeacherW3!2027", false)
	f.seedUser("s-w3", "student_w3", "student", "StudentW3!2027", false)
	cT := f.loginAs("teacher_w3", "TeacherW3!2027")
	cS := f.loginAs("student_w3", "StudentW3!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "Wave3课堂班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	// --- Part 1 (Item 4): Online assignment creation defaults assessment_date (CST UTC+8) & infers assessment_source from title ---
	for _, tc := range []struct {
		title      string
		wantDate   string
		wantSource string
	}{
		{"高二数学每日随堂测", "2027-01-02", "exit_ticket"},
		{"高二数学出门考01", "2027-01-02", "exit_ticket"},
		{"第一学期期末模拟考", "2027-01-02", "exam"},
		{"周末函数综合练习", "2027-01-02", "homework"},
	} {
		asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
			"classId": cls.ID,
			"title":   tc.title,
		}, cT, nil))
		var gotDate, gotSource string
		if err := f.pg.Pool.QueryRow(ctx,
			`SELECT coalesce(to_char(assessment_date, 'YYYY-MM-DD'), ''), coalesce(assessment_source, '') FROM batches WHERE id = $1`,
			asgn.BatchID,
		).Scan(&gotDate, &gotSource); err != nil {
			t.Fatalf("query batch assessment meta for %q: %v", tc.title, err)
		}
		if gotDate != tc.wantDate || gotSource != tc.wantSource {
			t.Fatalf("assignment %q assessment meta = (%q, %q), want (%q, %q)", tc.title, gotDate, gotSource, tc.wantDate, tc.wantSource)
		}
	}

	// --- Part 2 (1210-P0-2): candidate + answer_source='none' composite parts[*].analysisLatex & answerLatex isolation ---
	f.mustExec(`INSERT INTO questions (
		id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
		parts, answer_latex, analysis_latex, answer_source, created_at, updated_at
	) VALUES (
		'q-w3-cand-none', 't-w3', 'candidate', '数学', 'written', 12, '已知数列 $\{a_n\}$ 满足递推关系',
		'[{"id":"p1","partNo":"(1)","stemLatex":"求通项公式","maxScore":6,"answerLatex":"PART_UNVER_ANS_SECRET_91","analysisLatex":"PART_UNVER_ANAL_SECRET_92","rubric":[{"id":"r1","step":"构造等比","points":6}]},{"id":"p2","partNo":"(2)","stemLatex":"证明不等式","maxScore":6,"answerLatex":"","analysisLatex":"PART2_PROOF_AI_SECRET_93","rubric":[]}]'::jsonb,
		'TOP_UNVER_ANS_SECRET_90', 'TOP_UNVER_ANAL_SECRET_89', 'none', $1, $1
	)`, t0)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-w3-cand', 't-w3', '候选解答题卷', '数学', '[]'::jsonb, 'done', 'draft', $1, $1)`, t0)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pi-w3-cand', 'p-w3-cand', 'q-w3-cand-none', 't-w3', 0, '1', 12, $1, $1)`, t0)

	asgnCand := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "候选隔离测试作业", "paperId": "p-w3-cand", "showAnswers": true,
	}, cT, nil))
	f.doMultipart("/api/student/assignments/"+asgnCand.ID+"/submit", map[string]any{"note": "提交"}, []multipartFileSpec{
		{Field: "files", Filename: "a.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cS)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgnCand.ID+"/grade", nil, cT, nil)

	var subID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 's-w3'`, asgnCand.ID).Scan(&subID)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 0, max_score = 12, needs_review_count = 0 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 's-w3'`, asgnCand.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-w3-cand', $1, 'pi-w3-cand', 'pi-w3-cand', 'q-w3-cand-none', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 12, 'ok', 'a_n=n', '学生通项错', $2)`, subID, t0)

	retRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgnCand.ID+"/return", nil, cT, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("return assignment: %d %s", retRec.Code, retRec.Body.String())
	}

	// Student endpoints (GET /api/student/assignments/:id, GET /api/student/mistakes, GET /api/student/mistakes/export)
	for _, path := range []string{
		"/api/student/assignments/" + asgnCand.ID,
		"/api/student/mistakes",
		"/api/student/mistakes/export?format=md&includeAnswers=true&includeAnalysis=true",
	} {
		rr := f.doJSON(http.MethodGet, path, nil, cS, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET %s failed: %d %s", path, rr.Code, rr.Body.String())
		}
		for _, secret := range []string{
			"TOP_UNVER_ANAL_SECRET_89", "PART_UNVER_ANAL_SECRET_92", "PART2_PROOF_AI_SECRET_93",
		} {
			if strings.Contains(rr.Body.String(), secret) {
				t.Fatalf("GET %s leaked unverified AI analysis %s: %s", path, secret, rr.Body.String())
			}
		}
		if !strings.Contains(path, "/export") {
			for _, ansSecret := range []string{"TOP_UNVER_ANS_SECRET_90", "PART_UNVER_ANS_SECRET_91"} {
				if strings.Contains(rr.Body.String(), ansSecret) {
					t.Fatalf("student view %s leaked unverified AI answer %s: %s", path, ansSecret, rr.Body.String())
				}
			}
		}
	}

	// Teacher class-student mistakes endpoint: MUST suppress top-level analysisLatex AND parts[*].analysisLatex when suppressAI=true!
	clsMisRec := f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students/s-w3/mistakes", nil, cT, nil)
	if clsMisRec.Code != http.StatusOK {
		t.Fatalf("GET class student mistakes: %d %s", clsMisRec.Code, clsMisRec.Body.String())
	}
	for _, secret := range []string{"TOP_UNVER_ANAL_SECRET_89", "PART_UNVER_ANAL_SECRET_92", "PART2_PROOF_AI_SECRET_93"} {
		if strings.Contains(clsMisRec.Body.String(), secret) {
			t.Fatalf("teacher class-student mistakes leaked unverified AI analysis %s: %s", secret, clsMisRec.Body.String())
		}
	}

	// --- Part 3 (1210-P1-1): Read-side filter hides unpublished/unreturned mistakes with empty corrections while keeping personal notes & corrected rows ---
	f.mustExec(`INSERT INTO mistakes (id, owner_id, question_id, question_result_id, history_result_ids, title, stem_latex, student_wrong_latex, corrections, created_at, updated_at)
		VALUES ('m-w3-personal', 's-w3', NULL, NULL, '[]'::jsonb, '纯个人自建错题', '自建题干 1+1', '3', '[]'::jsonb, $1, $1)`, t0)

	// Unpublish batch while qr-w3-cand mistake has corrections='[]' -> qr-w3-cand mistake hidden, m-w3-personal retained!
	f.mustExec(`UPDATE batches SET published = false WHERE id = $1`, asgnCand.BatchID)
	listUnpub := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil))
	if len(listUnpub) != 1 || listUnpub[0].ID != "m-w3-personal" {
		t.Fatalf("expected only personal note visible when batch unpublished and corrections=[], got %+v", listUnpub)
	}

	// Add student correction to the unpublished mistake -> retained with personal corrections (without leaking source/slice)!
	f.mustExec(`UPDATE mistakes SET corrections = '[{"createdAt":"2027-01-01T21:00:00.000Z","answer":"订正通项"}]'::jsonb WHERE owner_id = 's-w3' AND question_result_id = 'qr-w3-cand'`)
	listWithCorr := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil))
	if len(listWithCorr) != 2 {
		t.Fatalf("expected personal note + corrected mistake visible even when batch unpublished, got %d: %+v", len(listWithCorr), listWithCorr)
	}
}
