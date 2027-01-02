package db

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMigration0034Wave4RemediationPG(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := runMigrationsUpTo(ctx, pool, "0033_wave3_remediation"); err != nil {
		t.Fatal(err)
	}

	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, q)
		}
	}

	exec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
		VALUES ('t1', 't_mig34', 'teacher', 'fixture', '{}'::jsonb, now()),
		       ('s1', 's_mig34', 'student', 'fixture', '{}'::jsonb, now())`)
	exec(`INSERT INTO classes (id, owner_id, name, code, created_at)
		VALUES ('c1', 't1', '初三一班', '343434', now())`)
	exec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		VALUES ('p1', 't1', '综合卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'library', now(), now())`)

	// Seed batches covering exit_ticket, exam, mixed priority, untouched homework/NULL date, and explicit sources.
	exec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, assessment_source, assessment_date, created_at)
		VALUES
		('b-exit-1', 't1', 'c1', 'p1', '第5周出门测', 'homework', NULL, now()),
		('b-exit-2', 't1', 'c1', 'p1', '期中随堂测', NULL, NULL, now()),
		('b-exit-3', 't1', 'c1', 'p1', '函数出口测', 'homework', NULL, now()),
		('b-exam-1', 't1', 'c1', 'p1', '初三数学期中考试', 'homework', NULL, now()),
		('b-exam-2', 't1', 'c1', 'p1', '三月阶段测', NULL, NULL, now()),
		('b-hw-keep', 't1', 'c1', 'p1', '第3周课后作业', 'homework', NULL, now()),
		('b-null-keep', 't1', 'c1', 'p1', '常规测评', NULL, NULL, now()),
		('b-explicit', 't1', 'c1', 'p1', '出门考但已指定exam', 'exam', NULL, now())`)

	// Seed taxonomy nodes + questions with unadopted AI candidates.
	exec(`INSERT INTO taxonomy_nodes (id, owner_id, subject, name, sort_order)
		VALUES ('tn-geo', 't1', '数学', '几何', 0),
		       ('tn-cir', 't1', '数学', '圆', 1)`)
	exec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, knowledge_points, created_at, updated_at)
		VALUES
		('q-tax', 't1', 'verified', '数学', 'written', 5, '圆与几何综合题', '[]'::jsonb, '1', '正常解析', 'teacher', '["圆","AI候选1","AI候选2"]'::jsonb, now(), now()),
		('q-unver', 't1', 'candidate', '数学', 'written', 5, '未审AI题', '[]'::jsonb, '2', 'AI未审解析', 'none', '[]'::jsonb, now(), now()),
		('q-conflict', 't1', 'candidate', '数学', 'written', 5, '冲突标记题', '[]'::jsonb, '3', '[多窗口冲突待核] 保留3', 'teacher', '[]'::jsonb, now(), now()),
		('q-part-sbx', 't1', 'verified', '数学', 'written', 10, '几何沙箱未验题', '[{"id":"p1","partNo":"(1)","stemLatex":"求角","analysisLatex":"[几何未经数值沙箱验证]"}]'::jsonb, '60', '顶层干净', 'official', '[]'::jsonb, now(), now()),
		('q-clean', 't1', 'verified', '数学', 'written', 5, '已审干净题', '[]'::jsonb, '4', '标准权威解析', 'teacher', '[]'::jsonb, now(), now())`)

	exec(`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
		VALUES
		('m-unver', 't1', 'q-unver', 't1', '未审AI题', 'DIRTY_UNVER', now(), now()),
		('m-conflict', 't1', 'q-conflict', 't2', '冲突标记题', 'DIRTY_CONFLICT', now(), now()),
		('m-part-sbx', 's1', 'q-part-sbx', 't3', '几何沙箱未验题', 'DIRTY_SBX', now(), now()),
		('m-clean', 't1', 'q-clean', 't4', '已审干净题', '标准权威解析', now(), now())`)

	applied, err := runMigrationsUpTo(ctx, pool, "0034_wave4_remediation")
	if err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}
	if len(applied) == 0 || applied[len(applied)-1] != "0034_wave4_remediation" {
		t.Fatalf("expected 0034_wave4_remediation applied, got %v", applied)
	}

	// 1. Verify batches.assessment_source backfill and that assessment_date stays NULL everywhere.
	assertBatch := func(id string, wantSrc *string) {
		t.Helper()
		var gotSrc *string
		var gotDate *time.Time
		if err := pool.QueryRow(ctx, `SELECT assessment_source, assessment_date FROM batches WHERE id=$1`, id).Scan(&gotSrc, &gotDate); err != nil {
			t.Fatalf("query batch %s: %v", id, err)
		}
		if gotDate != nil {
			t.Fatalf("batch %s assessment_date MUST remain NULL, got %v", id, *gotDate)
		}
		if (wantSrc == nil) != (gotSrc == nil) || (wantSrc != nil && *wantSrc != *gotSrc) {
			t.Fatalf("batch %s assessment_source = %v, want %v", id, gotSrc, wantSrc)
		}
	}
	strPtr := func(s string) *string { return &s }
	assertBatch("b-exit-1", strPtr("exit_ticket"))
	assertBatch("b-exit-2", strPtr("exit_ticket"))
	assertBatch("b-exit-3", strPtr("exit_ticket"))
	assertBatch("b-exam-1", strPtr("exam"))
	assertBatch("b-exam-2", strPtr("exam"))
	assertBatch("b-hw-keep", strPtr("homework"))
	assertBatch("b-null-keep", nil)
	assertBatch("b-explicit", strPtr("exam"))

	// 2. Verify mistakes.analysis_latex scrub.
	assertMistakeAna := func(id, want string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("mistake %s analysis_latex = %q (err=%v), want %q", id, got, err, want)
		}
	}
	assertMistakeAna("m-unver", "")
	assertMistakeAna("m-conflict", "")
	assertMistakeAna("m-part-sbx", "")
	assertMistakeAna("m-clean", "标准权威解析")

	// 3. Verify updated question_topics() trigger preserves unadopted AI candidates on topic_ids append & remove.
	exec(`UPDATE questions SET topic_ids='["tn-cir","tn-geo"]'::jsonb WHERE id='q-tax'`)
	var kps, tids string
	if err := pool.QueryRow(ctx, `SELECT knowledge_points::text, topic_ids::text FROM questions WHERE id='q-tax'`).Scan(&kps, &tids); err != nil {
		t.Fatal(err)
	}
	if kps != `["圆", "几何", "AI候选1", "AI候选2"]` || tids != `["tn-cir", "tn-geo"]` {
		t.Fatalf("append topic_ids lost unadopted AI candidates: kps=%s tids=%s", kps, tids)
	}

	// Remove official node tn-cir while tn-cir still exists in taxonomy_nodes -> removes "圆", keeps "几何" and AI candidates!
	exec(`UPDATE questions SET topic_ids = topic_ids - 'tn-cir' WHERE id='q-tax'`)
	if err := pool.QueryRow(ctx, `SELECT knowledge_points::text, topic_ids::text FROM questions WHERE id='q-tax'`).Scan(&kps, &tids); err != nil {
		t.Fatal(err)
	}
	if kps != `["几何", "AI候选1", "AI候选2"]` || tids != `["tn-geo"]` {
		t.Fatalf("removing official topic_id lost AI candidates or failed to strip deleted label: kps=%s tids=%s", kps, tids)
	}

	// 4. Re-execute 0034 SQL directly to verify strict idempotency.
	raw0034, err := os.ReadFile(filepath.Join("migrations", "0034_wave4_remediation.sql"))
	if err != nil {
		t.Fatalf("read 0034 migration: %v", err)
	}
	exec(string(raw0034))
	assertBatch("b-exit-1", strPtr("exit_ticket"))
	assertBatch("b-exam-1", strPtr("exam"))
	assertBatch("b-null-keep", nil)
	assertMistakeAna("m-clean", "标准权威解析")
}
