package db

import (
	"os"
	"path/filepath"
	"testing"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestMigration0033Wave3RemediationPG(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := runMigrationsUpTo(ctx, pool, "0032_audit_wave2_remediation"); err != nil {
		t.Fatal(err)
	}

	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, q)
		}
	}

	exec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
		VALUES ('t1', 't_mig33', 'teacher', 'fixture', '{}'::jsonb, now()),
		       ('s1', 's_mig33', 'student', 'fixture', '{}'::jsonb, now())`)

	exec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		VALUES ('p-lib', 't1', '正式入库卷', '数学', '[{"key":"a.pdf","name":"a.pdf","mime":"application/pdf","bytes":10}]'::jsonb, '[]'::jsonb, 'done', 'library', now(), now()),
		       ('p-draft', 't1', '草稿卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'draft', now(), now())`)

	// 1. Unverified questions with answer_source='none' carrying top-level or parts[*].analysisLatex
	exec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, figure_kind, reviewed_svg_hash, figure_svg, created_at, updated_at)
		VALUES
		('q-cand-top', 't1', 'candidate', '数学', 'written', 10, '求证 f(x)>=0', '[]'::jsonb, '', 'AI 顶层未核解析', 'none', 'none', NULL, NULL, now(), now()),
		('q-inc-part', 't1', 'incomplete', '数学', 'written', 10, '复合解答题', '[{"id":"p1","partNo":"(1)","stemLatex":"第一问","analysisLatex":"AI 子问未核解析"}]'::jsonb, '', '', 'none', 'none', NULL, NULL, now(), now()),
		('q-cand-empty', 't1', 'candidate', '数学', 'written', 10, '无解析候选题', '[{"id":"p1","partNo":"(1)","stemLatex":"第一问","analysisLatex":"   "}]'::jsonb, '', '   ', 'none', 'none', NULL, NULL, now(), now()),
		('q-promo-none', 't1', 'candidate', '数学', 'fill', 5, '已知 x+1=3，求 x', '[]'::jsonb, '2', '移项得 x=2', 'official', 'none', NULL, NULL, now(), now()),
		('q-promo-svg', 't1', 'candidate', '数学', 'written', 8, '如图，求圆面积', '[]'::jsonb, '\pi', '半径为1', 'teacher', 'geometry', md5('<svg><circle r="2"/></svg>'), '<svg><circle r="2"/></svg>', now(), now()),
		('q-hold-unrev-svg', 't1', 'candidate', '数学', 'written', 8, '如图未审矢量', '[]'::jsonb, '4', '正常解析', 'official', 'geometry', NULL, '<svg><circle r="2"/></svg>', now(), now()),
		('q-hold-conflict', 't1', 'candidate', '数学', 'written', 8, '答案冲突题', '[]'::jsonb, '5', '【冲突待核】模型与答案不一致', 'official', 'none', NULL, NULL, now(), now()),
		('q-hold-sandbox', 't1', 'candidate', '数学', 'written', 8, '几何未验题', '[]'::jsonb, '6', '此结论未经数值沙箱验证', 'teacher', 'none', NULL, NULL, now(), now()),
		('q-hold-placeholder', 't1', 'candidate', '数学', 'written', 8, '第 5 题（可在试卷校对台补全原题干）', '[]'::jsonb, '7', '正常解析', 'official', 'none', NULL, NULL, now(), now()),
		('q-hold-draft', 't1', 'candidate', '数学', 'fill', 5, '草稿卷题目', '[]'::jsonb, '9', '正常解析', 'official', 'none', NULL, NULL, now(), now())`)

	exec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES
		('pi-inc-part', 'p-draft', 'q-inc-part', 't1', 0, '1', 10, now(), now()),
		('pi-promo-none', 'p-lib', 'q-promo-none', 't1', 0, '1', 5, now(), now()),
		('pi-promo-svg', 'p-lib', 'q-promo-svg', 't1', 1, '2', 8, now(), now()),
		('pi-hold-svg', 'p-lib', 'q-hold-unrev-svg', 't1', 2, '3', 8, now(), now()),
		('pi-hold-conf', 'p-lib', 'q-hold-conflict', 't1', 3, '4', 8, now(), now()),
		('pi-hold-sbx', 'p-lib', 'q-hold-sandbox', 't1', 4, '5', 8, now(), now()),
		('pi-hold-ph', 'p-lib', 'q-hold-placeholder', 't1', 5, '6', 8, now(), now()),
		('pi-hold-draft', 'p-draft', 'q-hold-draft', 't1', 1, '2', 5, now(), now())`)

	exec(`INSERT INTO mistakes (id, owner_id, question_id, paper_question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at)
		VALUES
		('m-unver-1', 't1', 'q-cand-top', NULL, '第1题', '求证', '错解', 'POLLUTED_AI_TOP', now(), now()),
		('m-unver-2', 's1', NULL, 'pi-inc-part', '第2题', '复合题', '错解', 'POLLUTED_AI_PART_SLOT', now(), now()),
		('m-ver-keep', 's1', 'q-promo-none', 'pi-promo-none', '第3题', '已知 x+1=3', '1', '移项得 x=2', now(), now())`)

	applied, err := RunMigrations(ctx, pool)
	if err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}
	if len(applied) == 0 {
		t.Fatal("expected 0033_wave3_remediation to be applied")
	}

	assertAnswerSource := func(id, want string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT answer_source FROM questions WHERE id = $1`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("question %s answer_source = %q (err=%v), want %q", id, got, err, want)
		}
	}
	assertAnswerSource("q-cand-top", "ai_generated")
	assertAnswerSource("q-inc-part", "ai_generated")
	assertAnswerSource("q-cand-empty", "none")

	assertMistakeAnal := func(id, want string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("mistake %s analysis_latex = %q (err=%v), want %q", id, got, err, want)
		}
	}
	assertMistakeAnal("m-unver-1", "")
	assertMistakeAnal("m-unver-2", "")
	assertMistakeAnal("m-ver-keep", "移项得 x=2")

	assertPoolStatus := func(id, want string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id = $1`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("question %s pool_status = %q (err=%v), want %q", id, got, err, want)
		}
	}
	assertPoolStatus("q-promo-none", "verified")
	assertPoolStatus("q-promo-svg", "verified")
	assertPoolStatus("q-hold-unrev-svg", "candidate")
	assertPoolStatus("q-hold-conflict", "candidate")
	assertPoolStatus("q-hold-sandbox", "candidate")
	assertPoolStatus("q-hold-placeholder", "candidate")
	assertPoolStatus("q-hold-draft", "candidate")

	// Re-execute 0033 SQL directly to verify idempotency.
	raw0033, err := os.ReadFile(filepath.Join("migrations", "0033_wave3_remediation.sql"))
	if err != nil {
		t.Fatalf("read 0033 migration: %v", err)
	}
	exec(string(raw0033))
	assertPoolStatus("q-promo-none", "verified")
	assertPoolStatus("q-hold-unrev-svg", "candidate")
	assertMistakeAnal("m-ver-keep", "移项得 x=2")
}
