package classroom_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_ClassMistakesStripsUnverifiedPartsAnswerAndRubricPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	now := time.Date(2027, 1, 2, 11, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-cm5", "teacher_cm5", "teacher", "TeacherCm5!2027", false)
	f.seedUser("s-cm5", "stu_cm5", "student", "StuCm5!2027", false)
	cT := f.loginAs("teacher_cm5", "TeacherCm5!2027")
	cS := f.loginAs("stu_cm5", "StuCm5!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "复合题脱敏班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-cm5', 't-cm5', '复合题脱敏卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":20}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, parts, created_at, updated_at) VALUES
		('q-cm5-clean', 't-cm5', 'verified',  '数学', 'written', 10, '干净题', 'TOP_CLEAN', '干净解析', 'official',
		 '[{"id":"p1","partNo":"(1)","answerLatex":"CLEAN_PART_ANS","analysisLatex":"CLEAN_PART_ANA","rubric":[{"id":"r1","step":"CLEAN_RUB","points":10}]}]'::jsonb, $1, $1),
		('q-cm5-ai',    't-cm5', 'candidate', '数学', 'written', 10, '未审AI题', 'TOP_AI', 'AI解析', 'ai_generated',
		 '[{"id":"p2","partNo":"(1)","answerLatex":"HIDE_AI_PART_ANS","analysisLatex":"HIDE_AI_PART_ANA","rubric":[{"id":"r2","step":"HIDE_AI_RUB","points":10}]}]'::jsonb, $1, $1),
		('q-cm5-conf',  't-cm5', 'verified',  '数学', 'written', 10, '冲突题', 'TOP_CONF', '顶层冲突待核', 'teacher',
		 '[{"id":"p3","partNo":"(1)","answerLatex":"HIDE_CONF_PART_ANS","analysisLatex":"HIDE_CONF_PART_ANA","rubric":[{"id":"r3","step":"HIDE_CONF_RUB","points":10}]}]'::jsonb, $1, $1),
		('q-cm5-sand',  't-cm5', 'verified',  '数学', 'written', 10, '未验算题', 'TOP_SAND', '顶层正常', 'official',
		 '[{"id":"p4","partNo":"(1)","answerLatex":"HIDE_SAND_PART_ANS","analysisLatex":"未经数值沙箱验证","rubric":[{"id":"r4","step":"HIDE_SAND_RUB","points":10}]}]'::jsonb, $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-cm5-1', 'p-cm5', 'q-cm5-clean', 't-cm5', 0, '1', 10, $1, $1),
		('pi-cm5-2', 'p-cm5', 'q-cm5-ai',    't-cm5', 1, '2', 10, $1, $1),
		('pi-cm5-3', 'p-cm5', 'q-cm5-conf',  't-cm5', 2, '3', 10, $1, $1),
		('pi-cm5-4', 'p-cm5', 'q-cm5-sand',  't-cm5', 3, '4', 10, $1, $1)
	`, now)
	f.mustExec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, published, show_answers, created_at)
		VALUES ('b-cm5', 't-cm5', $1, 'p-cm5', '复合脱敏批次', true, true, $2)`, cls.ID, now)
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ('sub-cm5', 'b-cm5', 's-cm5', '学生甲', '[]'::jsonb, 1, 'done', 0, 40, $1, $1)`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr-cm5-1', 'sub-cm5', 'pi-cm5-1', 'pi-cm5-1', 'q-cm5-clean', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '错1', $1),
		('qr-cm5-2', 'sub-cm5', 'pi-cm5-2', 'pi-cm5-2', 'q-cm5-ai',    1, '2', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '错2', $1),
		('qr-cm5-3', 'sub-cm5', 'pi-cm5-3', 'pi-cm5-3', 'q-cm5-conf',  2, '3', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '错3', $1),
		('qr-cm5-4', 'sub-cm5', 'pi-cm5-4', 'pi-cm5-4', 'q-cm5-sand',  3, '4', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '错4', $1)
	`, now)

	resp := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students/s-cm5/mistakes", nil, cT, nil))
	if len(resp.Items) != 4 {
		t.Fatalf("expected 4 items, got %d", len(resp.Items))
	}
	type partView struct {
		AnswerLatex   string `json:"answerLatex"`
		AnalysisLatex string `json:"analysisLatex"`
		Rubric        []any  `json:"rubric"`
	}
	for _, it := range resp.Items {
		var parts []partView
		if err := json.Unmarshal(it.Parts, &parts); err != nil {
			t.Fatalf("unmarshal parts for q%s: %v", it.QuestionNo, err)
		}
		if len(parts) != 1 {
			t.Fatalf("expected 1 part for q%s, got %d", it.QuestionNo, len(parts))
		}
		if it.QuestionNo == "1" {
			if parts[0].AnswerLatex != "CLEAN_PART_ANS" || parts[0].AnalysisLatex != "CLEAN_PART_ANA" || len(parts[0].Rubric) != 1 {
				t.Fatalf("clean verified question stripped unexpectedly: %+v", parts[0])
			}
			continue
		}
		if parts[0].AnswerLatex != "" || parts[0].AnalysisLatex != "" || len(parts[0].Rubric) != 0 {
			t.Fatalf("suppressed question q%s leaked part fields: %+v", it.QuestionNo, parts[0])
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_ShowAnswersToggleFalsePreservesLatestVisibleAnalysisPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-sa5", "teacher_sa5", "teacher", "TeacherSa5!2027", false)
	f.seedUser("s-sa5", "stu_sa5", "student", "StuSa5!2027", false)
	cT := f.loginAs("teacher_sa5", "TeacherSa5!2027")
	cS := f.loginAs("stu_sa5", "StuSa5!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "多轮作业保护班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-sa5', 't-sa5', '多轮卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":20}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at)
		VALUES ('q-sa5', 't-sa5', 'verified', '数学', 'written', 10, '复用母题', '42', 'LATEST_VISIBLE_ANALYSIS', 'official', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pi-sa5', 'p-sa5', 'q-sa5', 't-sa5', 0, '1', 10, $1, $1)`, now)

	aOld := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "旧作业A1", "paperId": "p-sa5", "showAnswers": true,
	}, cT, nil))
	aNew := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "新作业A2", "paperId": "p-sa5", "showAnswers": true,
	}, cT, nil))

	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at) VALUES
		('sub-sa-old', $1, 's-sa5', '旧卷', '[]'::jsonb, 1, 'done', 0, 10, $3, $3),
		('sub-sa-new', $2, 's-sa5', '新卷', '[]'::jsonb, 1, 'done', 0, 10, $4, $4)`,
		aOld.BatchID, aNew.BatchID, now, now.Add(time.Minute))
	f.mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES
		('as-sa-old', $1, 's-sa5', 'sub-sa-old', 'graded', $3, $3),
		('as-sa-new', $2, 's-sa5', 'sub-sa-new', 'graded', $4, $4)`,
		aOld.ID, aNew.ID, now, now.Add(time.Minute))
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr-sa-old', 'sub-sa-old', 'pi-sa5', 'pi-sa5', 'q-sa5', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '旧错', $1),
		('qr-sa-new', 'sub-sa-new', 'pi-sa5', 'pi-sa5', 'q-sa5', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '新错', $2)`,
		now, now.Add(time.Minute))

	if rec := f.doJSON(http.MethodPost, "/api/assignments/"+aOld.ID+"/return", nil, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("return old: %d %s", rec.Code, rec.Body.String())
	}
	f.setClock(now.Add(time.Minute))
	if rec := f.doJSON(http.MethodPost, "/api/assignments/"+aNew.ID+"/return", nil, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("return new: %d %s", rec.Code, rec.Body.String())
	}

	var beforeAna string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id='s-sa5' AND question_id='q-sa5'`).Scan(&beforeAna); err != nil {
		t.Fatal(err)
	}
	if beforeAna != "LATEST_VISIBLE_ANALYSIS" {
		t.Fatalf("expected LATEST_VISIBLE_ANALYSIS before toggle, got %q", beforeAna)
	}

	// Toggle OLD assignment showAnswers=false -> MUST preserve latest visible assignment's analysis!
	if rec := f.doJSON(http.MethodPatch, "/api/assignments/"+aOld.ID, map[string]any{"showAnswers": false}, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("toggle old showAnswers=false: %d %s", rec.Code, rec.Body.String())
	}
	var afterOldToggle string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id='s-sa5' AND question_id='q-sa5'`).Scan(&afterOldToggle); err != nil {
		t.Fatal(err)
	}
	if afterOldToggle != "LATEST_VISIBLE_ANALYSIS" {
		t.Fatalf("toggling older assignment wiped latest visible analysis, got %q", afterOldToggle)
	}

	// Toggle NEW assignment showAnswers=false -> NOW analysis must be cleared!
	if rec := f.doJSON(http.MethodPatch, "/api/assignments/"+aNew.ID, map[string]any{"showAnswers": false}, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("toggle new showAnswers=false: %d %s", rec.Code, rec.Body.String())
	}
	var afterNewToggle string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id='s-sa5' AND question_id='q-sa5'`).Scan(&afterNewToggle); err != nil {
		t.Fatal(err)
	}
	if afterNewToggle != "" {
		t.Fatalf("expected empty analysis after newest assignment hides answers, got %q", afterNewToggle)
	}
}
