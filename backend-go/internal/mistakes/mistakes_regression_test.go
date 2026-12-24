package mistakes_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes"
)

func TestMistakesOwnerIsolationNonNullPartsAndHeadMimeGuards(t *testing.T) {
	f := newMistakeFixture(t)
	f.seedUser("t1", "t_iso", "teacher", "StrongPass!1234")
	f.seedUser("s1", "stu_iso", "student", "StrongPass!1234")
	tCookie := f.login("t_iso", "StrongPass!1234")

	now := time.Date(2026, 5, 5, 0, 0, 0, 0, time.UTC)
	seedStmts := []string{
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c-iso', 't1', '隔离班', '333333', $1)`,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at) VALUES ('p-iso', 't1', '隔离卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ('q-t1', 't1', 'verified', '数学', 'written', 5, '教师原题干', '[]'::jsonb, '[]'::jsonb, 'auto', 'null'::jsonb, 'A', '教师解析', 'teacher', 'none', 'auto', '[]'::jsonb, '[]'::jsonb, '', 1, '教师原题干', '', $1, $1),
		        ('q-s1', 's1', 'verified', '数学', 'written', 5, '学生干扰题', '[]'::jsonb, '[]'::jsonb, 'auto', '[]'::jsonb, 'B', '学生解析', 'teacher', 'none', 'auto', '[]'::jsonb, '[]'::jsonb, '', 1, '学生干扰题', '', $1, $1)`,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ('pq-iso', 'p-iso', 'q-t1', 't1', 0, '1', 5, $1, $1)`,
		`INSERT INTO batches (id, owner_id, paper_id, class_id, title, created_at) VALUES ('b-iso', 't1', 'p-iso', 'c-iso', '隔离批次', $1)`,
		`INSERT INTO submissions (id, batch_id, label, student_id, source_files, status, created_at, updated_at) VALUES ('sub-iso', 'b-iso', '王五', 's1', '[]'::jsonb, 'done', $1, $1)`,
		`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, verdict, score, max_score, status, wrong_excerpt_latex, comment, updated_at) VALUES ('qr-iso', 'sub-iso', 'pq-iso', NULL, 0, '1', 1, 'wrong', 0, 5, 'ok', '摘录', '', $1)`,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, topic_ids, favorite, mastered, corrections, similar_items, attempt_count, history_result_ids, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ('m-t1', 't1', 'qr-iso', 'pq-iso', 'q-t1', '教师错题', '教师原题干', '错', '教师解析', 'auto', '[]'::jsonb, false, false, '[]'::jsonb, '[]'::jsonb, 1, '[]'::jsonb, '教师原题干', '', $1, $1),
		        ('m-s1', 's1', 'qr-iso', 'pq-iso', 'q-s1', '学生错题', '学生干扰题', '错', '学生解析', 'auto', '[]'::jsonb, false, false, '[]'::jsonb, '[]'::jsonb, 1, '[]'::jsonb, '学生干扰题', '', $1, $1)`,
	}
	for i, stmt := range seedStmts {
		if _, err := f.pg.Pool.Exec(context.Background(), stmt, now); err != nil {
			t.Fatalf("seed isolation fixture step %d: %v", i, err)
		}
	}

	// 1. Student mistake on same question_result_id MUST NOT pollute teacher attachSources (R1-P1-3)
	//    AND legacy 'null'::jsonb in paper_questions.parts MUST serialize as [] (R2-P0-1)
	recList := f.doJSON(http.MethodGet, "/mistakes", nil, tCookie)
	if recList.Code != http.StatusOK {
		t.Fatalf("GET /mistakes failed: %d %s", recList.Code, recList.Body.String())
	}
	if strings.Contains(recList.Body.String(), `"parts":null`) {
		t.Fatalf("response leaked null parts: %s", recList.Body.String())
	}
	var list []mistakes.MistakeView
	if err := json.Unmarshal(recList.Body.Bytes(), &list); err != nil || len(list) != 1 {
		t.Fatalf("decode list failed: err=%v len=%d", err, len(list))
	}
	if list[0].PaperQuestionID == nil || *list[0].PaperQuestionID != "pq-iso" {
		t.Fatalf("student mistake polluted teacher paperQuestionId: %+v", list[0])
	}
	if string(list[0].Parts) != "[]" {
		t.Fatalf("expected parts '[]', got %s", string(list[0].Parts))
	}

	// 2. HEAD /api/mistakes/{id}/corrections/0/image returns 200 with empty body (R1-P2-2)
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	recCorr := f.doJSON(http.MethodPost, "/mistakes/m-t1/corrections", map[string]any{
		"answer":    "订正",
		"imageData": base64.StdEncoding.EncodeToString(pngBytes),
		"imageMime": "image/png",
	}, tCookie)
	if recCorr.Code != http.StatusOK {
		t.Fatalf("POST correction failed: %d %s", recCorr.Code, recCorr.Body.String())
	}
	headReq := httptest.NewRequest(http.MethodHead, "/api/mistakes/m-t1/corrections/0/image", nil)
	headReq.Header.Set("Origin", mTestOrigin)
	headReq.AddCookie(tCookie)
	headRec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(headRec, headReq)
	if headRec.Code != http.StatusOK || headRec.Body.Len() != 0 {
		t.Fatalf("HEAD correction image failed: status=%d bodyLen=%d", headRec.Code, headRec.Body.Len())
	}
	if headRec.Header().Get("Content-Type") != "image/png" || headRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected HEAD headers: %+v", headRec.Header())
	}

	// 3. MIME fallback whitelist rejects spoofed text/html in DB (R1-P2-3)
	if err := f.store.Put(context.Background(), "mistakes/m-t1/corrections/spoof.bin", []byte("<html><script>alert(1)</script></html>")); err != nil {
		t.Fatalf("put spoof file: %v", err)
	}
	if _, err := f.pg.Pool.Exec(context.Background(),
		`UPDATE mistakes SET corrections = '[{"createdAt":"2026-05-05T00:00:00.000Z","answer":"x","imageKey":"mistakes/m-t1/corrections/spoof.bin","imageMime":"text/html"}]'::jsonb WHERE id = 'm-t1'`); err != nil {
		t.Fatalf("inject spoof mime: %v", err)
	}
	recSpoof := f.doJSON(http.MethodGet, "/mistakes/m-t1/corrections/0/image", nil, tCookie)
	if recSpoof.Code != http.StatusOK || recSpoof.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("expected application/octet-stream fallback for spoofed text/html, got status=%d ct=%s", recSpoof.Code, recSpoof.Header().Get("Content-Type"))
	}

	// 4. NUL byte rejection on PATCH /api/mistakes/{id} (R1-P2-1) & rebinding paperQuestionId (R1-P0-2)
	recNul := f.doJSON(http.MethodPatch, "/mistakes/m-t1", map[string]any{"analysisLatex": "bad\x00text"}, tCookie)
	if recNul.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on NUL analysisLatex, got %d %s", recNul.Code, recNul.Body.String())
	}
	recRebind := f.doJSON(http.MethodPatch, "/mistakes/m-t1", map[string]any{"paperQuestionId": "pq-iso"}, tCookie)
	if recRebind.Code != http.StatusOK {
		t.Fatalf("PATCH rebind paperQuestionId failed: %d %s", recRebind.Code, recRebind.Body.String())
	}

	// 5. IsMistakeFigureKeyReferenced protects spatial_regions & JSONB sub-figures on delete (R1-P2-3)
	sharedKey := "questions/q-t1/figures/opt-A-shared.png"
	if err := f.store.Put(context.Background(), sharedKey, pngBytes); err != nil {
		t.Fatalf("put sharedKey: %v", err)
	}
	if _, err := f.pg.Pool.Exec(context.Background(),
		`UPDATE questions SET structured_options = jsonb_build_array(jsonb_build_object('key','A','contentLatex','x','figureSvg',null,'figureImageKey',$1::text)) WHERE id = 'q-t1'`,
		sharedKey,
	); err != nil {
		t.Fatalf("seed shared figure ref on question: %v", err)
	}
	if _, err := f.pg.Pool.Exec(context.Background(),
		`UPDATE mistakes SET figure_image_key = $1 WHERE id = 'm-t1'`,
		sharedKey,
	); err != nil {
		t.Fatalf("seed shared figure ref on mistake: %v", err)
	}
	recDel := f.doJSON(http.MethodDelete, "/mistakes/m-t1", nil, tCookie)
	if recDel.Code != http.StatusNoContent {
		t.Fatalf("DELETE /mistakes/m-t1 failed: %d %s", recDel.Code, recDel.Body.String())
	}
	if _, err := f.store.Get(context.Background(), sharedKey, 1024); err != nil {
		t.Fatalf("shared JSONB option figure was wrongly deleted on mistake delete: %v", err)
	}
}

// TestMistakesPaperQuestionBindRebindUnbindSyncsQuestionID verifies R2 P1-2:
// binding, rebinding, and unbinding paperQuestionId keeps mistakes.question_id synchronized
// so attachSources & GetMistakeOverview never wipe paperQuestionId to null or mix old/new question fields.
func TestMistakesPaperQuestionBindRebindUnbindSyncsQuestionID(t *testing.T) {
	f := newMistakeFixture(t)
	f.seedUser("t1", "t_bind", "teacher", "StrongPass!1234")
	tCookie := f.login("t_bind", "StrongPass!1234")
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

	stmts := []string{
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, created_at, updated_at)
		 VALUES ('p-bind', 't1', '绑定测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', $1, $1)`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, created_at, updated_at) VALUES
		 ('q-a', 't1', 'verified', '数学', 'written', 10, '母题A题干', '[{"id":"pa","partNo":"(1)","maxScore":4,"stemLatex":"A小问"}]'::jsonb, 'A答', 'A解', $1, $1),
		 ('q-b', 't1', 'verified', '数学', 'written', 12, '母题B题干', '[{"id":"pb","partNo":"(1)","maxScore":6,"stemLatex":"B小问"}]'::jsonb, 'B答', 'B解', $1, $1)`,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, created_at, updated_at) VALUES
		 ('pq-a', 'p-bind', 'q-a', 't1', 0, '1', 10, NULL, $1, $1),
		 ('pq-b', 'p-bind', 'q-b', 't1', 1, '2', 15, '{"pb":9}'::jsonb, $1, $1)`,
		`INSERT INTO batches (id, owner_id, paper_id, title, created_at) VALUES ('b-bind', 't1', 'p-bind', '批次B', $1)`,
		`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at) VALUES ('s-bind', 'b-bind', '学生', '[]'::jsonb, 'done', $1, $1)`,
		`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, verdict, score, max_score, status, updated_at)
		 VALUES ('qr-pinned', 's-bind', 'pq-a', 'q-a', 0, '1', 1, 'wrong', 0, 10, 'ok', $1)`,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, figure_mode, created_at, updated_at)
		 VALUES ('m-pinned', 't1', 'qr-pinned', 'pq-a', 'q-a', '历史绑定错题', '母题A题干', 'A解', 'auto', $1, $1)`,
	}
	for i, s := range stmts {
		if _, err := f.pg.Pool.Exec(ctx, s, now); err != nil {
			t.Fatalf("seed step %d failed: %v", i, err)
		}
	}

	// 1. POST manual mistake bound to pq-a -> mistakes.question_id MUST be set to 'q-a'
	recCreate := f.doJSON(http.MethodPost, "/mistakes", map[string]any{
		"title":           "手录绑定错题",
		"stemLatex":       "手录占位",
		"paperQuestionId": "pq-a",
	}, tCookie)
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("POST /mistakes failed: %d %s", recCreate.Code, recCreate.Body.String())
	}
	var created mistakes.MistakeView
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)
	if created.PaperQuestionID == nil || *created.PaperQuestionID != "pq-a" || created.QuestionID == nil || *created.QuestionID != "q-a" {
		t.Fatalf("expected created mistake bound to pq-a/q-a, got pq=%v q=%v", created.PaperQuestionID, created.QuestionID)
	}

	// 2. PATCH manual mistake rebinding pq-a -> pq-b -> MUST update question_id='q-b', keep paperQuestionId='pq-b', and apply part_scores_override (9)!
	recRebind := f.doJSON(http.MethodPatch, "/mistakes/"+created.ID, map[string]any{"paperQuestionId": "pq-b"}, tCookie)
	if recRebind.Code != http.StatusOK {
		t.Fatalf("PATCH rebind failed: %d %s", recRebind.Code, recRebind.Body.String())
	}
	var rebound mistakes.MistakeView
	_ = json.Unmarshal(recRebind.Body.Bytes(), &rebound)
	if rebound.PaperQuestionID == nil || *rebound.PaperQuestionID != "pq-b" || rebound.QuestionID == nil || *rebound.QuestionID != "q-b" {
		t.Fatalf("rebound mistake lost paperQuestionId or questionId: pq=%v q=%v", rebound.PaperQuestionID, rebound.QuestionID)
	}
	if rebound.StemLatex != "母题B题干" || !strings.Contains(string(rebound.Parts), `"maxScore":9`) {
		t.Fatalf("rebound mistake mixed old/new fields or missed part_scores_override: stem=%q parts=%s", rebound.StemLatex, string(rebound.Parts))
	}

	// 3. PATCH manual mistake unbinding paperQuestionId=null -> clears question_id=NULL too
	recUnbind := f.doJSON(http.MethodPatch, "/mistakes/"+created.ID, map[string]any{"paperQuestionId": nil}, tCookie)
	if recUnbind.Code != http.StatusOK {
		t.Fatalf("PATCH unbind failed: %d %s", recUnbind.Code, recUnbind.Body.String())
	}
	var dbQID *string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT question_id FROM mistakes WHERE id = $1`, created.ID).Scan(&dbQID)
	if dbQID != nil {
		t.Fatalf("expected unbind to clear mistakes.question_id, got %v", *dbQID)
	}

	// 4. PATCH exam-graded mistake pinned to qr.question_id='q-a' trying to cross-rebind to pq-b ('q-b') -> 409 Conflict!
	rec409 := f.doJSON(http.MethodPatch, "/mistakes/m-pinned", map[string]any{"paperQuestionId": "pq-b"}, tCookie)
	if rec409.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on cross-question rebind of exam mistake, got %d %s", rec409.Code, rec409.Body.String())
	}
}
