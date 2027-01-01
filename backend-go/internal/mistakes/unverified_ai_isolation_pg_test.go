package mistakes_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMistakesReadSideIsolatesUnverifiedAIAndRebindFallbackPG(t *testing.T) {
	f := newMistakeFixture(t)
	f.seedUser("t1", "t_unver", "teacher", "StrongPass!1234")
	tCookie := f.login("t_unver", "StrongPass!1234")
	ctx := context.Background()
	now := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)

	candParts := `[{"id":"p1","partNo":"(1)","maxScore":5,"stemLatex":"求导","answerLatex":"2x","analysisLatex":"UNVER_PART_SECRET_1"},{"id":"p2","partNo":"(2)","maxScore":5,"stemLatex":"求极值","answerLatex":"0","analysisLatex":"UNVER_PART_SECRET_2"}]`
	rebindParts := `[{"id":"rp1","partNo":"(1)","maxScore":6,"stemLatex":"换绑原题小问","answerLatex":"3","analysisLatex":"REBIND_UNVER_PART_SECRET"}]`
	verifiedParts := `[{"id":"vp1","partNo":"(1)","maxScore":5,"stemLatex":"已审小问","answerLatex":"1","analysisLatex":"VERIFIED_PART_KEEP"}]`

	stmts := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, created_at, updated_at)
		  VALUES ('p-u', 't1', '隔离卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', $1, $1)`, []any{now}},
		{`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, created_at, updated_at)
		  VALUES
		  ('q-cand-none', 't1', 'candidate', '数学', 'written', 10, '候选题干', $2::jsonb, '2x', 'UNVER_TOP_SECRET', 'none', $1, $1),
		  ('q-rebind-old', 't1', 'candidate', '数学', 'written', 6, '换绑历史未核母题', $3::jsonb, '3', 'REBIND_UNVER_TOP_SECRET', 'ai_generated', $1, $1),
		  ('q-rebind-new', 't1', 'verified', '数学', 'written', 6, '换绑后新母题', '[]'::jsonb, '9', '新母题解析', 'teacher', $1, $1),
		  ('q-verified', 't1', 'verified', '数学', 'written', 5, '已审干净母题', $4::jsonb, '1', 'VERIFIED_TOP_KEEP', 'teacher', $1, $1)`,
			[]any{now, candParts, rebindParts, verifiedParts}},
		{`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		  VALUES
		  ('pq-cand', 'p-u', 'q-cand-none', 't1', 0, '1', 10, $1, $1),
		  ('pq-rebound', 'p-u', 'q-rebind-new', 't1', 1, '2', 6, $1, $1),
		  ('pq-ver', 'p-u', 'q-verified', 't1', 2, '3', 5, $1, $1)`, []any{now}},
		{`INSERT INTO batches (id, owner_id, paper_id, title, created_at) VALUES ('b-u', 't1', 'p-u', '批改批次', $1)`, []any{now}},
		{`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at) VALUES ('sub-u', 'b-u', '学生甲', '[]'::jsonb, 'done', $1, $1)`, []any{now}},
		// qr-rebind points to historical question q-rebind-old while pq-rebound was rebound to q-rebind-new!
		{`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, verdict, score, max_score, status, updated_at)
		  VALUES ('qr-rebind', 'sub-u', 'pq-rebound', 'q-rebind-old', 1, '2', 1, 'wrong', 0, 6, 'ok', $1)`, []any{now}},
		{`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, figure_mode, created_at, updated_at)
		  VALUES
		  ('m-cand-none', 't1', NULL, 'pq-cand', 'q-cand-none', '候选错题', '候选题干', 'CACHED_POLLUTED_TOP', 'auto', $1, $1),
		  ('m-rebind-fb', 't1', 'qr-rebind', 'pq-rebound', 'q-rebind-new', '换绑回退错题', '换绑后新母题', 'CACHED_REBIND_TOP', 'auto', $1, $1),
		  ('m-verified', 't1', NULL, 'pq-ver', 'q-verified', '已审错题', '已审干净母题', 'VERIFIED_TOP_KEEP', 'auto', $1, $1)`, []any{now}},
	}
	for i, s := range stmts {
		if _, err := f.pg.Pool.Exec(ctx, s.sql, s.args...); err != nil {
			t.Fatalf("seed step %d: %v", i, err)
		}
	}

	// 1. GET /api/mistakes MUST scrub top-level analysisLatex and parts[*].analysisLatex for unverified AI & slot-rebind fallback!
	recList := f.doJSON(http.MethodGet, "/mistakes", nil, tCookie)
	if recList.Code != http.StatusOK {
		t.Fatalf("GET /mistakes failed: %d %s", recList.Code, recList.Body.String())
	}
	bodyStr := recList.Body.String()
	for _, secret := range []string{
		"UNVER_TOP_SECRET", "UNVER_PART_SECRET_1", "UNVER_PART_SECRET_2", "CACHED_POLLUTED_TOP",
		"REBIND_UNVER_TOP_SECRET", "REBIND_UNVER_PART_SECRET", "CACHED_REBIND_TOP",
	} {
		if strings.Contains(bodyStr, secret) {
			t.Fatalf("GET /mistakes leaked unverified AI secret %q in response: %s", secret, bodyStr)
		}
	}

	var items []mistakes.MistakeView
	if err := json.Unmarshal(recList.Body.Bytes(), &items); err != nil {
		t.Fatalf("decode mistakes: %v", err)
	}
	byID := make(map[string]mistakes.MistakeView, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	if byID["m-cand-none"].AnalysisLatex != "" || !strings.Contains(string(byID["m-cand-none"].Parts), `"analysisLatex":""`) {
		t.Fatalf("m-cand-none did not suppress analysis: %+v parts=%s", byID["m-cand-none"], string(byID["m-cand-none"].Parts))
	}
	if byID["m-rebind-fb"].AnalysisLatex != "" || byID["m-rebind-fb"].StemLatex != "换绑历史未核母题" {
		t.Fatalf("m-rebind-fb fallback mismatch: stem=%q ana=%q", byID["m-rebind-fb"].StemLatex, byID["m-rebind-fb"].AnalysisLatex)
	}
	if byID["m-verified"].AnalysisLatex != "VERIFIED_TOP_KEEP" || !strings.Contains(string(byID["m-verified"].Parts), "VERIFIED_PART_KEEP") {
		t.Fatalf("m-verified lost verified analysis: ana=%q parts=%s", byID["m-verified"].AnalysisLatex, string(byID["m-verified"].Parts))
	}

	// 2. Manual POST /api/mistakes binding to unverified paperQuestionId must NOT copy unverified analysisLatex into DB.
	recCreate := f.doJSON(http.MethodPost, "/mistakes", map[string]any{
		"title":           "手录未审绑定",
		"stemLatex":       "占位",
		"paperQuestionId": "pq-cand",
	}, tCookie)
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("POST /mistakes failed: %d %s", recCreate.Code, recCreate.Body.String())
	}
	var created mistakes.MistakeView
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)
	var dbAna string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, created.ID).Scan(&dbAna)
	if created.AnalysisLatex != "" || dbAna != "" {
		t.Fatalf("POST /mistakes copied unverified analysis: view=%q db=%q", created.AnalysisLatex, dbAna)
	}
}
