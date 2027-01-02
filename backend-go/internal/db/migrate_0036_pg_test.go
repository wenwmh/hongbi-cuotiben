package db

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestMigration0036BackfillTriggersAndHardCheckConstraintPG(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := runMigrationsUpTo(ctx, pool, "0035_wave5_remediation"); err != nil {
		t.Fatal(err)
	}

	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, q)
		}
	}

	exec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
		VALUES ('t36', 'teacher_0036', 'teacher', 'fixture', '{}'::jsonb, now()),
		       ('s36', 'student_0036', 'student', 'fixture', '{}'::jsonb, now())`)

	// Relax legacy answer_source check temporarily to simulate a historical ghost 'ai_unverified' row before 0036.
	exec(`ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_answer_source_check`)

	exec(`INSERT INTO questions (
		id, owner_id, pool_status, subject, kind, default_max_score,
		stem_latex, parts, answer_latex, analysis_latex, answer_source, created_at, updated_at
	) VALUES
		('q-clean-official', 't36', 'verified', '数学', 'written', 5, '已知 x+1=3，求 x', '[]'::jsonb, '2', '移项得 x=2', 'official', now(), now()),
		('q-no-truth',       't36', 'verified', '数学', 'written', 5, '无答案正式题干', '[]'::jsonb, '', '', 'none', now(), now()),
		('q-none-with-ana',  't36', 'verified', '数学', 'written', 5, '无来源带AI解析题', '[]'::jsonb, '', '疑似AI生成解析', 'none', now(), now()),
		('q-ghost-src',      't36', 'verified', '数学', 'written', 5, '历史幽灵来源题', '[]'::jsonb, '3', 'AI解析', 'ai_unverified', now(), now()),
		('q-ai-ver',         't36', 'verified', '数学', 'written', 5, 'AI生成直接标已审', '[]'::jsonb, '4', 'AI推导', 'ai_generated', now(), now()),
		('q-ph-top',         't36', 'verified', '数学', 'written', 5, '第 5 题（自由直批占位，待补充原题干）', '[]'::jsonb, '5', '解析', 'teacher', now(), now()),
		('q-ph-part',        't36', 'verified', '数学', 'written', 8, '复合题主干完整', '[{"id":"p1","partNo":"(1)","stemLatex":"题干待补全","analysisLatex":"干净"}]'::jsonb, '6', '干净', 'official', now(), now()),
		('q-conf-top',       't36', 'verified', '数学', 'written', 5, '冲突题主干', '[]'::jsonb, '7', '推导\n[多窗口答案冲突待核]', 'teacher', now(), now()),
		('q-sbx-part',       't36', 'verified', '数学', 'written', 8, '几何复合题', '[{"id":"p1","partNo":"(1)","stemLatex":"求角A","analysisLatex":"[几何定锚未经数值沙箱验证]"}]'::jsonb, '60', '顶层干净', 'official', now(), now())`)

	exec(`ALTER TABLE questions ADD CONSTRAINT questions_answer_source_check
		CHECK (answer_source IN ('official', 'ai_generated', 'teacher', 'none')) NOT VALID`)

	exec(`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
		VALUES
		('m-clean', 't36', 'q-clean-official', '干净错题', '已知 x+1=3', '移项得 x=2', now(), now()),
		('m-conf',  's36', 'q-conf-top',       '冲突错题', '冲突题主干', 'DIRTY_CONFLICT_CACHED', now(), now()),
		('m-sbx',   's36', 'q-sbx-part',       '沙箱错题', '几何复合题', 'DIRTY_SANDBOX_CACHED', now(), now()),
		('m-ai',    't36', 'q-ai-ver',         'AI错题',   'AI生成题',   'DIRTY_AI_CACHED', now(), now())`)

	applied, err := runMigrationsUpTo(ctx, pool, "0036_shift_left_invariants")
	if err != nil {
		t.Fatalf("runMigrationsUpTo 0036: %v", err)
	}
	if len(applied) == 0 || applied[len(applied)-1] != "0036_shift_left_invariants" {
		t.Fatalf("expected 0036_shift_left_invariants applied, got %v", applied)
	}
	exec(`ALTER TABLE questions VALIDATE CONSTRAINT questions_answer_source_check`)

	assertQ := func(id, wantPool, wantSrc, wantWitness string, wantConflict, wantPH bool) {
		t.Helper()
		var gotPool, gotSrc, gotWitness string
		var gotConflict, gotPH bool
		if err := pool.QueryRow(ctx, `
			SELECT pool_status, answer_source, math_witness_status, has_answer_conflict, is_placeholder_stem
			FROM questions WHERE id = $1`, id,
		).Scan(&gotPool, &gotSrc, &gotWitness, &gotConflict, &gotPH); err != nil {
			t.Fatalf("query question %s: %v", id, err)
		}
		if gotPool != wantPool || gotSrc != wantSrc || gotWitness != wantWitness || gotConflict != wantConflict || gotPH != wantPH {
			t.Fatalf("question %s state = (pool=%s src=%s witness=%s conflict=%v ph=%v), want (pool=%s src=%s witness=%s conflict=%v ph=%v)",
				id, gotPool, gotSrc, gotWitness, gotConflict, gotPH, wantPool, wantSrc, wantWitness, wantConflict, wantPH)
		}
	}

	assertQ("q-clean-official", "verified", "official", "not_applicable", false, false)
	assertQ("q-no-truth", "verified", "none", "not_applicable", false, false)
	assertQ("q-none-with-ana", "candidate", "none", "not_applicable", false, false)
	assertQ("q-ghost-src", "candidate", "ai_generated", "not_applicable", false, false)
	assertQ("q-ai-ver", "candidate", "ai_generated", "not_applicable", false, false)
	assertQ("q-ph-top", "incomplete", "teacher", "not_applicable", false, true)
	assertQ("q-ph-part", "incomplete", "official", "not_applicable", false, true)
	assertQ("q-conf-top", "candidate", "teacher", "not_applicable", true, false)
	assertQ("q-sbx-part", "candidate", "official", "unverified", false, false)

	assertMistakeAna := func(id, want string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("mistake %s analysis_latex = %q (err=%v), want %q", id, got, err, want)
		}
	}
	assertMistakeAna("m-clean", "移项得 x=2")
	assertMistakeAna("m-conf", "")
	assertMistakeAna("m-sbx", "")
	assertMistakeAna("m-ai", "")

	// Runtime BEFORE INSERT trigger automatic sync, clamping, and ghost answer_source normalization.
	exec(`INSERT INTO questions (
		id, owner_id, pool_status, subject, kind, default_max_score,
		stem_latex, parts, answer_latex, analysis_latex, answer_source, math_witness_status, created_at, updated_at
	) VALUES
		('rt-word-ph',   't36', 'verified', '数学', 'written', 5, '（Word 试卷内容）', '[]'::jsonb, '1', '干净', 'official', 'not_applicable', now(), now()),
		('rt-bare-no',   't36', 'verified', '数学', 'written', 5, '第 12 题', '[]'::jsonb, '1', '干净', 'teacher', 'not_applicable', now(), now()),
		('rt-ghost-ai',  't36', 'verified', '数学', 'written', 5, '完整题干A', '[]'::jsonb, '1', '解析A', 'ai_unverified', 'not_applicable', now(), now()),
		('rt-short-sbx', 't36', 'verified', '数学', 'written', 5, '完整题干B', '[]'::jsonb, '2', '结论[未经沙箱验证]', 'teacher', 'verified', now(), now()),
		('rt-falsified', 't36', 'verified', '数学', 'written', 5, '完整题干C', '[]'::jsonb, '3', '干净文本但沙箱证伪', 'official', 'falsified', now(), now())`)

	assertQ("rt-word-ph", "incomplete", "official", "not_applicable", false, true)
	assertQ("rt-bare-no", "incomplete", "teacher", "not_applicable", false, true)
	assertQ("rt-ghost-ai", "candidate", "ai_generated", "not_applicable", false, false)
	assertQ("rt-short-sbx", "candidate", "teacher", "unverified", false, false)
	assertQ("rt-falsified", "candidate", "official", "falsified", false, false)

	// Clearing conflict marker on UPDATE clears marker-induced has_answer_conflict and allows verified promotion.
	exec(`UPDATE questions SET analysis_latex = '人工核定后的权威解析', pool_status = 'verified' WHERE id = 'q-conf-top'`)
	assertQ("q-conf-top", "verified", "teacher", "not_applicable", false, false)

	// Runtime mistakes trigger scrubs unverified/conflicted question analysis on INSERT/UPDATE.
	exec(`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
		VALUES ('m-rt-dirty', 's36', 'rt-falsified', '证伪题错题', '完整题干C', 'LEAKED_FALSIFIED_ANALYSIS', now(), now())`)
	assertMistakeAna("m-rt-dirty", "")

	// Verify hard CHECK constraint questions_verified_trust_chk directly rejects invalid 'verified' rows if trigger is bypassed.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `ALTER TABLE questions DISABLE TRIGGER aa_enforce_question_trust`); err != nil {
		t.Fatal(err)
	}
	_, chkErr := tx.Exec(ctx, `UPDATE questions SET pool_status = 'verified' WHERE id = 'rt-falsified'`)
	var pgErr *pgconn.PgError
	if !errors.As(chkErr, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "questions_verified_trust_chk" {
		t.Fatalf("expected 23514 questions_verified_trust_chk violation when trigger disabled, got %v", chkErr)
	}
	_ = tx.Rollback(ctx)

	// Re-execute 0036 SQL directly to verify strict idempotency.
	raw0036, err := os.ReadFile(filepath.Join("migrations", "0036_shift_left_invariants.sql"))
	if err != nil {
		t.Fatalf("read 0036 migration: %v", err)
	}
	exec(string(raw0036))
	assertQ("q-clean-official", "verified", "official", "not_applicable", false, false)
	assertQ("q-no-truth", "verified", "none", "not_applicable", false, false)
	assertQ("q-conf-top", "verified", "teacher", "not_applicable", false, false)
}
