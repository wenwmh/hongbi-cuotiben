package db

import (
	"context"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func openEmptyPG16DB(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	baseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if baseURL == "" {
		if os.Getenv("REQUIRE_PG_TESTS") == "1" {
			t.Fatal("TEST_DATABASE_URL is required when REQUIRE_PG_TESTS=1")
		}
		t.Skip("TEST_DATABASE_URL is not set; skipping PG16 migration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	dbName := "hongbi_mig_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:14]
	adminConn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		t.Fatalf("connect admin db: %v", err)
	}
	quoted := `"` + strings.ReplaceAll(dbName, `"`, `""`) + `"`
	if _, err := adminConn.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		_ = adminConn.Close(ctx)
		t.Fatalf("create empty test db: %v", err)
	}
	_ = adminConn.Close(ctx)

	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	u.Path = "/" + dbName
	dbURL := u.String()

	pool, err := NewPool(ctx, PoolConfig{
		DatabaseURL:        dbURL,
		MaxConns:           4,
		MinConns:           1,
		StatementTimeoutMs: 15000,
		LockTimeoutMs:      5000,
		IdleInTxTimeoutMs:  10000,
	})
	if err != nil {
		t.Fatalf("open test pool: %v", err)
	}

	t.Cleanup(func() {
		pool.Close()
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer dropCancel()
		conn, err := pgx.Connect(dropCtx, baseURL)
		if err != nil {
			return
		}
		defer conn.Close(dropCtx)
		_, _ = conn.Exec(dropCtx, "DROP DATABASE IF EXISTS "+quoted+" WITH (FORCE)")
	})
	return pool, dbURL
}

func TestMigrate0017LosslessSSOTRetirementAndIdempotency(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := context.Background()

	// 1. Simulate existing production DB at 0000..0015.
	applied0015, err := runMigrationsUpTo(ctx, pool, "0015_spatial_provenance_and_indexes")
	if err != nil {
		t.Fatalf("apply migrations up to 0015: %v", err)
	}
	if len(applied0015) != 16 {
		t.Fatalf("expected 16 legacy migrations (0000..0015), got %d: %v", len(applied0015), applied0015)
	}

	// Verify paper_questions is still a physical table with HNSW/GIN indexes before 0017.
	var relkind string
	if err := pool.QueryRow(ctx, `SELECT c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname='paper_questions' AND n.nspname=current_schema()`).Scan(&relkind); err != nil {
		t.Fatalf("check pre-0017 paper_questions relkind: %v", err)
	}
	if relkind != "r" {
		t.Fatalf("expected physical table 'r' before 0017, got %q", relkind)
	}

	// 2. Seed realistic legacy data:
	//    - paper with non-empty full_latex
	//    - normal SSOT question + paper_item + mirror paper_question (with custom rubric)
	//    - orphan paper_question (no questions row, no paper_items row)
	//    - question_result referencing orphan paper_question_id with NULL paper_item_id and NULL question_id
	//    - mistake referencing orphan paper_question_id with NULL question_id AND snapshot columns
	//    - manual standalone mistake (no paper_question_id, no question_id) whose snapshot columns must survive
	seedStmts := []string{
		`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
		 VALUES ('u1', 'teacher1', 'teacher', 'hash', '{}'::jsonb, now())`,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, created_at, updated_at)
		 VALUES ('p1', 'u1', '存量高一数学卷', '数学', '[]'::jsonb, '[]'::jsonb, 2, 'done', '完成', '\section{Legacy Full LaTeX}', now(), now())`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, rubric, created_at, updated_at)
		 VALUES ('q_ssot', 'u1', 'verified', '数学', 'written', 10, '已知 $x^2=4$',
		   '[{"id":"p1","partNo":"(1)","maxScore":4,"stemLatex":"第一问"},{"id":"p2","partNo":"(2)","maxScore":6,"stemLatex":"第二问"}]'::jsonb,
		   '[{"step":"默认步骤","score":10}]'::jsonb, now(), now())`,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, rubric_override, created_at, updated_at)
		 VALUES ('pi_ssot', 'p1', 'q_ssot', 'u1', 0, '1', 15, '{"p1":5,"p2":10}'::jsonb, '[{"step":"覆盖步骤","score":15}]'::jsonb, now(), now())`,
		// Deduplicated mirror row: DIFFERENT id ('pq_dup' != 'pi_ssot') on same (paper_id='p1', no='1') with question_id IS NULL!
		// Must NOT crash with 23503 FK violation, must NOT create ghost questions row 'pq_dup', and must realign qr_dup & m_dup to pi_ssot/q_ssot.
		`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, rubric, created_at, updated_at)
		 VALUES ('pq_dup', 'p1', 'u1', NULL, 0, '1', 'written', 15, '已知 $x^2=4$', '[{"step":"覆盖步骤","score":15}]'::jsonb, now(), now())`,
		// Orphan mirror row: question_id IS NULL, dirty legacy figure_mode, and no paper_items row exists yet!
		`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, answer_latex, figure_mode, rubric, created_at, updated_at)
		 VALUES ('pq_orphan', 'p1', 'u1', NULL, 1, '2', 'choice', 5, '孤儿题干 $a+b=3$', 'B', 'legacy_invalid', '[{"step":"选B","score":5}]'::jsonb, now(), now())`,
		`INSERT INTO batches (id, owner_id, title, paper_id, created_at)
		 VALUES ('b1', 'u1', '批次1', 'p1', now())`,
		`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at)
		 VALUES ('s1', 'b1', '张三', '[]'::jsonb, 'done', now(), now())`,
		`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, verdict, score, max_score, status, updated_at)
		 VALUES
		 ('qr_dup', 's1', 'pq_dup', NULL, NULL, 0, '1', 'wrong', 0, 15, 'ok', now()),
		 ('qr_orphan', 's1', 'pq_orphan', NULL, NULL, 1, '2', 'wrong', 0, 5, 'ok', now())`,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, created_at, updated_at)
		 VALUES
		 ('m_dup', 'u1', 'qr_dup', 'pq_dup', NULL, '去重镜像错题', '去重快照', '去重解析', NULL, NULL, 'auto', now(), now()),
		 ('m_orphan', 'u1', 'qr_orphan', 'pq_orphan', NULL, '孤儿错题', '快照题干', '快照解析', '<svg/>', 'figures/f1.png', 'image', now(), now()),
		 ('m_manual', 'u1', NULL, NULL, NULL, '手工错题', '手工题干', '手工解析', '<svg>manual</svg>', 'figures/manual.png', 'svg', now(), now())`,
	}
	for _, stmt := range seedStmts {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed legacy data failed (%s): %v", stmt[:40], err)
		}
	}

	// 3. Upgrade from 0015 up to 0017: must skip 0000..0015 and apply ONLY 0016 + 0017.
	appliedUpgrade, err := runMigrationsUpTo(ctx, pool, "0017_retire_paper_questions_mirror")
	if err != nil {
		t.Fatalf("runMigrationsUpTo 0017 failed: %v", err)
	}
	wantUpgrade := []string{
		"0016_m3_grading_and_classroom_indexes",
		"0017_retire_paper_questions_mirror",
	}
	if len(appliedUpgrade) != len(wantUpgrade) || appliedUpgrade[0] != wantUpgrade[0] || appliedUpgrade[1] != wantUpgrade[1] {
		t.Fatalf("unexpected newly applied migrations: got %v, want %v", appliedUpgrade, wantUpgrade)
	}

	// 4. Verify paper_questions is now a VIEW ('v'), and all duplicate indexes are gone.
	if err := pool.QueryRow(ctx, `SELECT c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname='paper_questions' AND n.nspname=current_schema()`).Scan(&relkind); err != nil {
		t.Fatalf("check post-0017 paper_questions relkind: %v", err)
	}
	if relkind != "v" {
		t.Fatalf("expected view 'v' after 0017, got %q", relkind)
	}

	var leftoverIdx int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN (
		'paper_questions_embedding_idx',
		'paper_questions_trgm_idx',
		'paper_questions_question_idx',
		'paper_questions_figure_image_key_idx',
		'paper_questions_structured_options_gin_idx',
		'paper_questions_parts_gin_idx'
	)`).Scan(&leftoverIdx); err != nil {
		t.Fatalf("query leftover paper_questions indexes: %v", err)
	}
	if leftoverIdx != 0 {
		t.Fatalf("expected 0 leftover paper_questions indexes, found %d", leftoverIdx)
	}

	// 5. Verify 0016 composite indexes exist.
	var idx0016 int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN (
		'assignments_owner_class_idx',
		'assignment_submissions_assignment_state_idx',
		'question_results_submission_order_idx'
	)`).Scan(&idx0016); err != nil {
		t.Fatalf("query 0016 indexes: %v", err)
	}
	if idx0016 != 3 {
		t.Fatalf("expected 3 indexes from 0016, found %d", idx0016)
	}

	// 6. Verify orphan paper_questions row was losslessly backfilled (dirty figure_mode -> 'auto')
	//    AND deduplicated mirror row 'pq_dup' created ZERO ghost questions rows!
	var qStem, piQID, piNo, qFigMode string
	if err := pool.QueryRow(ctx, `SELECT q.stem_latex, pi.question_id, pi.no, q.figure_mode FROM paper_items pi JOIN questions q ON q.id = pi.question_id WHERE pi.id = 'pq_orphan'`).Scan(&qStem, &piQID, &piNo, &qFigMode); err != nil {
		t.Fatalf("expected backfilled orphan paper_item 'pq_orphan': %v", err)
	}
	if qStem != "孤儿题干 $a+b=3$" || piQID != "pq_orphan" || piNo != "2" || qFigMode != "auto" {
		t.Fatalf("unexpected backfilled orphan row: stem=%q qid=%q no=%q mode=%q", qStem, piQID, piNo, qFigMode)
	}
	var ghostCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM questions WHERE id = 'pq_dup'`).Scan(&ghostCount); err != nil {
		t.Fatalf("check ghost question: %v", err)
	}
	if ghostCount != 0 {
		t.Fatalf("deduplicated mirror row 'pq_dup' must NOT create a ghost questions row, found %d", ghostCount)
	}

	// 7. Verify question_results & mistakes backfilled & realigned (for BOTH orphan and deduplicated mirror rows) + FKs point to paper_items.
	var qrDupItem, qrDupQ, qrDupPQ string
	if err := pool.QueryRow(ctx, `SELECT paper_item_id, question_id, paper_question_id FROM question_results WHERE id = 'qr_dup'`).Scan(&qrDupItem, &qrDupQ, &qrDupPQ); err != nil {
		t.Fatalf("query realigned qr_dup: %v", err)
	}
	if qrDupItem != "pi_ssot" || qrDupQ != "q_ssot" || qrDupPQ != "pi_ssot" {
		t.Fatalf("unexpected qr_dup realignment: item=%q qid=%q pqid=%q", qrDupItem, qrDupQ, qrDupPQ)
	}
	var mDupPQ, mDupQ string
	if err := pool.QueryRow(ctx, `SELECT paper_question_id, question_id FROM mistakes WHERE id = 'm_dup'`).Scan(&mDupPQ, &mDupQ); err != nil {
		t.Fatalf("query realigned m_dup: %v", err)
	}
	if mDupPQ != "pi_ssot" || mDupQ != "q_ssot" {
		t.Fatalf("unexpected m_dup realignment: pqid=%q qid=%q", mDupPQ, mDupQ)
	}

	var qrItemID, qrQID, qrPQID string
	if err := pool.QueryRow(ctx, `SELECT paper_item_id, question_id, paper_question_id FROM question_results WHERE id = 'qr_orphan'`).Scan(&qrItemID, &qrQID, &qrPQID); err != nil {
		t.Fatalf("query backfilled question_result: %v", err)
	}
	if qrItemID != "pq_orphan" || qrQID != "pq_orphan" || qrPQID != "pq_orphan" {
		t.Fatalf("unexpected question_result backfill: item=%q qid=%q pqid=%q", qrItemID, qrQID, qrPQID)
	}

	var mQID, mStem, mAnalysis, mSVG, mImgKey, mMode string
	if err := pool.QueryRow(ctx, `SELECT question_id, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode FROM mistakes WHERE id = 'm_orphan'`).Scan(&mQID, &mStem, &mAnalysis, &mSVG, &mImgKey, &mMode); err != nil {
		t.Fatalf("query backfilled mistake: %v", err)
	}
	if mQID != "pq_orphan" || mStem != "快照题干" || mAnalysis != "快照解析" || mSVG != "<svg/>" || mImgKey != "figures/f1.png" || mMode != "image" {
		t.Fatalf("unexpected mistake snapshot/backfill: qid=%q stem=%q img=%q", mQID, mStem, mImgKey)
	}

	var fkTargetCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND conname IN ('question_results_paper_question_id_fkey', 'mistakes_paper_question_id_fkey') AND confrelid = 'paper_items'::regclass`).Scan(&fkTargetCount); err != nil {
		t.Fatalf("query repointed FKs: %v", err)
	}
	if fkTargetCount != 2 {
		t.Fatalf("expected both legacy FKs repointed to paper_items, got %d", fkTargetCount)
	}

	// 8. Verify read-only compatibility view projects rubric_override, part_scores_override, and exact 30-column order.
	var viewCount int
	var viewRubric, viewParts string
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM paper_questions WHERE paper_id = 'p1'`).Scan(&viewCount); err != nil {
		t.Fatalf("query paper_questions view count: %v", err)
	}
	if viewCount != 2 {
		t.Fatalf("expected 2 rows in paper_questions view, got %d", viewCount)
	}
	if err := pool.QueryRow(ctx, `SELECT rubric::text, parts::text FROM paper_questions WHERE id = 'pi_ssot'`).Scan(&viewRubric, &viewParts); err != nil {
		t.Fatalf("query paper_questions view rubric & parts: %v", err)
	}
	if !strings.Contains(viewRubric, "覆盖步骤") {
		t.Fatalf("expected COALESCE(rubric_override, q.rubric) in view, got %s", viewRubric)
	}
	if !strings.Contains(viewParts, `"maxScore": 5`) && !strings.Contains(viewParts, `"maxScore":5`) {
		t.Fatalf("expected part_scores_override applied to p1 (5) in view parts, got %s", viewParts)
	}
	if !strings.Contains(viewParts, `"maxScore": 10`) && !strings.Contains(viewParts, `"maxScore":10`) {
		t.Fatalf("expected part_scores_override applied to p2 (10) in view parts, got %s", viewParts)
	}
	var col24, col27 string
	_ = pool.QueryRow(ctx, `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'paper_questions' AND ordinal_position = 24`).Scan(&col24)
	_ = pool.QueryRow(ctx, `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'paper_questions' AND ordinal_position = 27`).Scan(&col27)
	if col24 != "question_id" || col27 != "parts" {
		t.Fatalf("expected legacy view column order (col24=question_id, col27=parts), got col24=%q col27=%q", col24, col27)
	}

	// 9. Verify papers.full_latex column is dropped.
	var fullLatexCol int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'papers' AND column_name = 'full_latex'`).Scan(&fullLatexCol); err != nil {
		t.Fatalf("check papers.full_latex column: %v", err)
	}
	if fullLatexCol != 0 {
		t.Fatalf("expected papers.full_latex column to be dropped")
	}

	// 10. Apply any post-0017 migrations (0018, 0019, ...), verify 0018 columns & statement idempotency, then full RunMigrations idempotency & unknown migration guard.
	if _, err := RunMigrations(ctx, pool); err != nil {
		t.Fatalf("full RunMigrations after 0017 failed: %v", err)
	}
	for _, tc := range [][2]string{
		{"papers", "extract_run_id"},
		{"papers", "extract_token"},
		{"question_results", "recheck_status"},
		{"question_results", "recheck_reason"},
		{"question_results", "recheck_part_results"},
		{"submissions", "grading_anomalies"},
		{"submissions", "grading_anomalies_version"},
	} {
		var cnt int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
			tc[0], tc[1],
		).Scan(&cnt); err != nil || cnt != 1 {
			t.Fatalf("expected column %s.%s to exist (cnt=%d, err=%v)", tc[0], tc[1], cnt, err)
		}
	}
	if raw0018, err := embeddedMigrations.ReadFile("migrations/0018_extract_run_and_recheck_audit.sql"); err != nil {
		t.Fatalf("read 0018 migration: %v", err)
	} else if _, err := pool.Exec(ctx, string(raw0018)); err != nil {
		t.Fatalf("re-executing raw 0018 SQL must be idempotent: %v", err)
	}
	if raw0036, err := embeddedMigrations.ReadFile("migrations/0036_grading_anomalies_version.sql"); err != nil {
		t.Fatalf("read 0036 migration: %v", err)
	} else if _, err := pool.Exec(ctx, string(raw0036)); err != nil {
		t.Fatalf("re-executing raw 0036 SQL must be idempotent: %v", err)
	}
	again, err := RunMigrations(ctx, pool)
	if err != nil {
		t.Fatalf("second RunMigrations failed: %v", err)
	}
	if len(again) != 0 {
		t.Fatalf("expected idempotent 0 newly applied migrations, got %v", again)
	}

	if _, err := pool.Exec(ctx, `INSERT INTO hongbi_migrations(name) VALUES ('0017_unknown_name')`); err != nil {
		t.Fatalf("insert unknown migration row: %v", err)
	}
	if _, err := RunMigrations(ctx, pool); err == nil || !strings.Contains(err.Error(), "unknown migration") {
		t.Fatalf("expected error on unknown migration row, got: %v", err)
	}
}
