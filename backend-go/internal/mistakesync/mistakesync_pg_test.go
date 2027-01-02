package mistakesync_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakesync"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

type mistakeSnapshot struct {
	QuestionID     *string
	StemLatex      string
	AnalysisLatex  string
	FigureSvg      *string
	FigureImageKey *string
	FigureMode     string
	NormalizedText string
	EmbeddingSpace string
	HasEmbedding   bool
	UpdatedAt      time.Time
}

func readMistake(t *testing.T, pg *testpg.Harness, id string) mistakeSnapshot {
	t.Helper()
	var s mistakeSnapshot
	err := pg.Pool.QueryRow(context.Background(), `
		SELECT question_id, stem_latex, analysis_latex, figure_svg, figure_image_key,
		       figure_mode, normalized_text, embedding_space, (embedding IS NOT NULL), updated_at
		FROM mistakes WHERE id = $1`, id,
	).Scan(
		&s.QuestionID, &s.StemLatex, &s.AnalysisLatex, &s.FigureSvg, &s.FigureImageKey,
		&s.FigureMode, &s.NormalizedText, &s.EmbeddingSpace, &s.HasEmbedding, &s.UpdatedAt,
	)
	if err != nil {
		t.Fatalf("read mistake %s: %v", id, err)
	}
	return s
}

func zeroEmbedVectorLiteral() string {
	buf := make([]byte, 0, 3075)
	buf = append(buf, '[', '1')
	for i := 1; i < 1536; i++ {
		buf = append(buf, ',', '0')
	}
	buf = append(buf, ']')
	return string(buf)
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestSyncLinkedQuestionMistakesTx_InvariantsAndStudentGatesPG(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	t0 := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	t1 := t0.Add(5 * time.Second)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, sql)
		}
	}

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		('t-ms',      'tch_msync',      'teacher', 'h', '{}'::jsonb, $1),
		('s-ret-vis', 'stu_ret_vis',    'student', 'h', '{}'::jsonb, $1),
		('s-ret-hid', 'stu_ret_hid',    'student', 'h', '{}'::jsonb, $1),
		('s-graded',  'stu_not_ret',    'student', 'h', '{}'::jsonb, $1),
		('s-off-pub', 'stu_off_pub',    'student', 'h', '{}'::jsonb, $1),
		('s-off-unp', 'stu_off_unpub',  'student', 'h', '{}'::jsonb, $1),
		('s-left',    'stu_left_class', 'student', 'h', '{}'::jsonb, $1),
		('s-detach',  'stu_detached',   'student', 'h', '{}'::jsonb, $1)`, t0)

	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES
		('cls-ms', 't-ms', '同步测试一班', '654321', $1)`, t0)

	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES
		('mem-1', 'cls-ms', 's-ret-vis', $1),
		('mem-2', 'cls-ms', 's-ret-hid', $1),
		('mem-3', 'cls-ms', 's-graded',  $1),
		('mem-4', 'cls-ms', 's-off-pub', $1),
		('mem-5', 'cls-ms', 's-off-unp', $1),
		('mem-6', 'cls-ms', 's-detach',  $1)`, t0)
	// Note: s-left intentionally has NO membership row!

	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at) VALUES
		('p-ms', 't-ms', '同步母卷', '数学', '[]'::jsonb, 'done', 'library', $1, $1)`, t0)

	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at) VALUES
		('q-target', 't-ms', 'verified', '数学', 'written', 10, '旧题干', '2', '旧解析', 'teacher', $1, $1),
		('q-forked', 't-ms', 'verified', '数学', 'written', 10, '历史分叉题干', '9', '分叉解析', 'teacher', $1, $1)`, t0)

	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-target', 'p-ms', 'q-target', 't-ms', 0, '1', 10, $1, $1),
		('pi-other',  'p-ms', 'q-forked', 't-ms', 1, '2', 10, $1, $1)`, t0)

	// Batches:
	// b-on-vis: online assignment, show_answers=true
	// b-on-hid: online assignment, show_answers=false
	// b-off-pub: offline batch, published=true, show_answers=true
	// b-off-unp: offline batch, published=false, show_answers=true
	mustExec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, published, show_answers, created_at) VALUES
		('b-on-vis',  't-ms', 'cls-ms', 'p-ms', '在线开放答案', false, true,  $1),
		('b-on-hid',  't-ms', 'cls-ms', 'p-ms', '在线隐藏答案', false, false, $1),
		('b-off-pub', 't-ms', 'cls-ms', 'p-ms', '离线已发布',   true,  true,  $1),
		('b-off-unp', 't-ms', 'cls-ms', 'p-ms', '离线未发布',   false, true,  $1)`, t0)

	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES
		('a-on-vis', 't-ms', 'cls-ms', 'b-on-vis', '作业1', $1, $1),
		('a-on-hid', 't-ms', 'cls-ms', 'b-on-hid', '作业2', $1, $1)`, t0)

	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		('sub-ret-vis', 'b-on-vis',  's-ret-vis', '生1',   '[]'::jsonb, 'done', $1, $1),
		('sub-forked',  'b-on-vis',  's-ret-vis', '生1旧', '[]'::jsonb, 'done', $1, $1),
		('sub-graded',  'b-on-vis',  's-graded',  '生2',   '[]'::jsonb, 'done', $1, $1),
		('sub-left',    'b-on-vis',  's-left',    '生3',   '[]'::jsonb, 'done', $1, $1),
		('sub-ret-hid', 'b-on-hid',  's-ret-hid', '生4',   '[]'::jsonb, 'done', $1, $1),
		('sub-off-pub', 'b-off-pub', 's-off-pub', '生5',   '[]'::jsonb, 'done', $1, $1),
		('sub-off-unp', 'b-off-unp', 's-off-unp', '生6',   '[]'::jsonb, 'done', $1, $1)`, t0)

	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES
		('as-ret-vis', 'a-on-vis', 's-ret-vis', 'sub-ret-vis', 'returned', $1, $1,   $1),
		('as-graded',  'a-on-vis', 's-graded',  'sub-graded',  'graded',   $1, NULL, $1),
		('as-left',    'a-on-vis', 's-left',    'sub-left',    'returned', $1, $1,   $1),
		('as-ret-hid', 'a-on-hid', 's-ret-hid', 'sub-ret-hid', 'returned', $1, $1,   $1)`, t0)

	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qr-ret-vis', 'sub-ret-vis', 'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-forked',  'sub-forked',  'pi-target', 'pi-target', 'q-forked', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-graded',  'sub-graded',  'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-left',    'sub-left',    'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-ret-hid', 'sub-ret-hid', 'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-off-pub', 'sub-off-pub', 'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-off-unp', 'sub-off-unp', 'pi-target', 'pi-target', 'q-target', 0, '1', 'wrong', 0, 10, 'ok', $1)`, t0)

	mustExec(`INSERT INTO mistakes (
		id, owner_id, question_result_id, paper_question_id, question_id,
		title, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, normalized_text, created_at, updated_at
	) VALUES
		('m-01-tea',     't-ms',      NULL,         'pi-target', 'q-target', '师错题',   '旧题干', '旧解析', NULL,             'papers/p-ms/old-tea.png', 'image', '旧题干', $1, $1),
		('m-02-tea-leg', 't-ms',      NULL,         'pi-target', NULL,       '历史无QID', '旧题干', '',       NULL,             NULL,                      'auto',  '旧题干', $1, $1),
		('m-03-tea-oth', 't-ms',      NULL,         'pi-other',  NULL,       '非关联槽位', '无关题', '无关解', NULL,             NULL,                      'auto',  '无关题', $1, $1),
		('m-04-fork-qr', 's-ret-vis', 'qr-forked',  'pi-target', 'q-target', 'QR分叉',   '分叉干', '分叉解', NULL,             NULL,                      'auto',  '分叉干', $1, $1),
		('m-05-fork-m',  't-ms',      NULL,         'pi-target', 'q-forked', 'M分叉',    '分叉干', '分叉解', NULL,             NULL,                      'auto',  '分叉干', $1, $1),
		('m-06-detach',  's-detach',  NULL,         'pi-target', 'q-target', '已脱钩',   '快照干', '快照解', NULL,             'papers/p-ms/snap.png',    'image', '快照干', $1, $1),
		('m-07-left',    's-left',    'qr-left',    'pi-target', 'q-target', '退班生',   '旧题干', '旧解析', NULL,             NULL,                      'auto',  '旧题干', $1, $1),
		('m-08-graded',  's-graded',  'qr-graded',  'pi-target', 'q-target', '未发还生', '旧题干', '',       NULL,             NULL,                      'auto',  '旧题干', $1, $1),
		('m-09-off-unp', 's-off-unp', 'qr-off-unp', 'pi-target', 'q-target', '未发布生', '旧题干', '',       NULL,             NULL,                      'auto',  '旧题干', $1, $1),
		('m-10-ret-vis', 's-ret-vis', 'qr-ret-vis', 'pi-target', 'q-target', '已发还显', '旧题干', '旧解析', NULL,             'papers/p-ms/old-stu.png', 'image', '旧题干', $1, $1),
		('m-11-ret-hid', 's-ret-hid', 'qr-ret-hid', 'pi-target', 'q-target', '已发还隐', '旧题干', '脏解析', '<svg><rect/></svg>', 'papers/p-ms/hid-stu.png', 'image', '旧题干', $1, $1),
		('m-12-off-pub', 's-off-pub', 'qr-off-pub', 'pi-target', 'q-target', '离线公开', '旧题干', '旧解析', NULL,             NULL,                      'auto',  '旧题干', $1, $1)`, t0)

	// 1. ModeFull with verified illustration question + reusable image key:
	newIllKey := "questions/q-target/figures/new-ill.png"
	tx, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	retired, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx, mistakesync.SyncQuestionParams{
		Mode:                     mistakesync.ModeFull,
		QuestionID:               "q-target",
		TeacherOwnerID:           "t-ms",
		AffectedPaperQuestionIDs: []string{"pi-target"},
		PoolStatus:               "verified",
		AnswerSource:             "teacher",
		StemLatex:                "勘误后新题干",
		AnalysisLatex:            "权威新解析",
		NormalizedText:           "勘误后新题干",
		FigureKind:               "illustration",
		FigureImageKey:           &newIllKey,
		FigureMode:               "image",
		AutoLocalEmbed:           true,
		ComputeEmbed: func(seed string) (string, string) {
			return zeroEmbedVectorLiteral(), "local-test-v1"
		},
		Now: t1,
	})
	if err != nil {
		t.Fatalf("ModeFull sync failed: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	wantRetired := []string{"papers/p-ms/hid-stu.png", "papers/p-ms/old-stu.png", "papers/p-ms/old-tea.png"}
	if !reflect.DeepEqual(retired, wantRetired) {
		t.Fatalf("retired keys = %v, want %v", retired, wantRetired)
	}

	// Skipped rows MUST remain completely untouched at t0!
	for _, skippedID := range []string{
		"m-03-tea-oth", "m-04-fork-qr", "m-05-fork-m",
		"m-06-detach", "m-07-left", "m-08-graded", "m-09-off-unp",
	} {
		snap := readMistake(t, pg, skippedID)
		if !snap.UpdatedAt.Equal(t0) {
			t.Fatalf("expected %s skipped (updatedAt=%v), got %v", skippedID, t0, snap.UpdatedAt)
		}
	}

	// Teacher rows updated with stem, analysis, figure, and teacher local embedding:
	tea1 := readMistake(t, pg, "m-01-tea")
	if tea1.StemLatex != "勘误后新题干" || tea1.AnalysisLatex != "权威新解析" ||
		tea1.FigureImageKey == nil || *tea1.FigureImageKey != newIllKey ||
		!tea1.HasEmbedding || tea1.EmbeddingSpace != "local-test-v1" {
		t.Fatalf("teacher mistake mismatch: %+v", tea1)
	}
	teaLeg := readMistake(t, pg, "m-02-tea-leg")
	if teaLeg.QuestionID == nil || *teaLeg.QuestionID != "q-target" || teaLeg.StemLatex != "勘误后新题干" {
		t.Fatalf("legacy unbound teacher mistake not bound/synced: %+v", teaLeg)
	}

	// Student show_answers=true rows (online returned + offline published) got stem, analysis, and reusable illustration bitmap, without teacher embedding:
	for _, visID := range []string{"m-10-ret-vis", "m-12-off-pub"} {
		st := readMistake(t, pg, visID)
		if st.StemLatex != "勘误后新题干" || st.AnalysisLatex != "权威新解析" ||
			st.FigureImageKey == nil || *st.FigureImageKey != newIllKey || st.HasEmbedding {
			t.Fatalf("visible student mistake %s mismatch: %+v", visID, st)
		}
	}

	// Student show_answers=false row got updated stem, BUT empty analysis AND NULL figure_image_key & NULL figure_svg!
	hid := readMistake(t, pg, "m-11-ret-hid")
	if hid.StemLatex != "勘误后新题干" || hid.AnalysisLatex != "" || hid.FigureImageKey != nil || hid.FigureSvg != nil || hid.FigureMode != "auto" {
		t.Fatalf("show_answers=false student mistake leaked analysis or media: %+v", hid)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestSyncLinkedQuestionMistakesTx_VectorOnlyRedrawAndUnverifiedScrubPG(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	t0 := time.Date(2027, 1, 2, 14, 0, 0, 0, time.UTC)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, sql)
		}
	}

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		('t-vec', 'tch_vec', 'teacher', 'h', '{}'::jsonb, $1),
		('s-vis', 'stu_vis', 'student', 'h', '{}'::jsonb, $1),
		('s-hid', 'stu_hid', 'student', 'h', '{}'::jsonb, $1)`, t0)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c-vec', 't-vec', '几何班', '123789', $1)`, t0)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES
		('mv-1', 'c-vec', 's-vis', $1), ('mv-2', 'c-vec', 's-hid', $1)`, t0)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at) VALUES
		('p-vec', 't-vec', '几何卷', '数学', '[]'::jsonb, 'done', 'library', $1, $1)`, t0)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, figure_kind, created_at, updated_at) VALUES
		('q-vec', 't-vec', 'verified', '数学', 'written', 10, '如图求证', 'teacher', 'geometry', $1, $1)`, t0)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-vec', 'p-vec', 'q-vec', 't-vec', 0, '1', 10, $1, $1)`, t0)
	mustExec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, published, show_answers, created_at) VALUES
		('b-vis', 't-vec', 'c-vec', 'p-vec', '公开批次', true, true,  $1),
		('b-hid', 't-vec', 'c-vec', 'p-vec', '闭卷批次', true, false, $1)`, t0)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		('sub-vis', 'b-vis', 's-vis', '生显', '[]'::jsonb, 'done', $1, $1),
		('sub-hid', 'b-hid', 's-hid', '生隐', '[]'::jsonb, 'done', $1, $1)`, t0)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qr-vis', 'sub-vis', 'pi-vec', 'pi-vec', 'q-vec', 0, '1', 'wrong', 0, 10, 'ok', $1),
		('qr-hid', 'sub-hid', 'pi-vec', 'pi-vec', 'q-vec', 0, '1', 'wrong', 0, 10, 'ok', $1)`, t0)

	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('m-tea', 't-vec', NULL,     'pi-vec', 'q-vec', '师几何', '如图求证', '旧解析', 'papers/p-vec/tea-crop.png', 'image', $1, $1),
		('m-vis', 's-vis', 'qr-vis', 'pi-vec', 'q-vec', '生几何', '如图求证', '旧解析', 'papers/p-vec/stu-crop.png', 'image', $1, $1),
		('m-hid', 's-hid', 'qr-hid', 'pi-vec', 'q-vec', '隐几何', '如图求证', '',       'papers/p-vec/hid-crop.png', 'image', $1, $1)`, t0)

	// 1. ModeFull with VectorOnly ("geometry") + raster key + SVG + HasAnswerConflict=true:
	//    - Raster key MUST be blocked (NULL) on BOTH teacher and student!
	//    - Conflicted analysis MUST be scrubbed ("") on BOTH teacher and student!
	//    - SVG allowed on teacher and show_answers=true student, blocked (NULL) on show_answers=false student!
	svgV1 := `<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>`
	illegalRaster := "papers/p-vec/raw-geo.png"
	tx1, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx1.Rollback(ctx) }()
	ret1, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx1, mistakesync.SyncQuestionParams{
		Mode:              mistakesync.ModeFull,
		QuestionID:        "q-vec",
		TeacherOwnerID:    "t-vec",
		PoolStatus:        "candidate",
		AnswerSource:      "teacher",
		HasAnswerConflict: true,
		StemLatex:         "如图求证（修订）",
		AnalysisLatex:     "含冲突不可下发",
		NormalizedText:    "如图求证修订",
		FigureKind:        "geometry",
		FigureSvg:         &svgV1,
		FigureImageKey:    &illegalRaster,
		FigureMode:        "svg",
		Now:               t0.Add(time.Second),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := tx1.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wantRet1 := []string{"papers/p-vec/hid-crop.png", "papers/p-vec/stu-crop.png", "papers/p-vec/tea-crop.png"}
	if !reflect.DeepEqual(ret1, wantRet1) {
		t.Fatalf("ret1 = %v, want %v", ret1, wantRet1)
	}
	for _, id := range []string{"m-tea", "m-vis"} {
		s := readMistake(t, pg, id)
		if s.AnalysisLatex != "" || s.FigureImageKey != nil || s.FigureSvg == nil || *s.FigureSvg != svgV1 {
			t.Fatalf("%s failed vector-only / conflict suppression: %+v", id, s)
		}
	}
	sHid := readMistake(t, pg, "m-hid")
	if sHid.AnalysisLatex != "" || sHid.FigureImageKey != nil || sHid.FigureSvg != nil {
		t.Fatalf("m-hid leaked SVG on show_answers=false: %+v", sHid)
	}

	// 2. Non-reusable mistakes/cropped/* key on illustration MUST be rejected to NULL, and ModeRedrawSVG MUST clear residual bitmaps!
	mustExec(`UPDATE mistakes SET figure_image_key = 'papers/p-vec/residual.png', figure_mode = 'image' WHERE id IN ('m-tea', 'm-vis')`)
	legacyMistakeCrop := "mistakes/cropped/non-reusable.png"
	tx2, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx2.Rollback(ctx) }()
	if _, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx2, mistakesync.SyncQuestionParams{
		Mode:           mistakesync.ModeRecropStem,
		QuestionID:     "q-vec",
		TeacherOwnerID: "t-vec",
		FigureKind:     "illustration",
		FigureImageKey: &legacyMistakeCrop,
		Now:            t0.Add(2 * time.Second),
	}); err != nil {
		t.Fatal(err)
	}
	if err := tx2.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if readMistake(t, pg, "m-vis").FigureImageKey != nil {
		t.Fatal("expected mistakes/cropped/* rejected by ReusableImageKey")
	}

	// Seed residual bitmap again, then test ModeRedrawSVG clears figure_image_key = NULL and retires it!
	mustExec(`UPDATE mistakes SET figure_image_key = 'papers/p-vec/residual-before-svg.png', figure_mode = 'image' WHERE id IN ('m-tea', 'm-vis')`)
	svgV2 := `<svg viewBox="0 0 20 20"><path d="M1 1L19 19"/></svg>`
	tx3, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx3.Rollback(ctx) }()
	ret3, err := mistakesync.SyncLinkedQuestionMistakesTx(ctx, tx3, mistakesync.SyncQuestionParams{
		Mode:           mistakesync.ModeRedrawSVG,
		QuestionID:     "q-vec",
		TeacherOwnerID: "t-vec",
		FigureKind:     "geometry",
		FigureSvg:      &svgV2,
		Now:            t0.Add(3 * time.Second),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := tx3.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ret3, []string{"papers/p-vec/residual-before-svg.png"}) {
		t.Fatalf("ModeRedrawSVG retired keys = %v, want [papers/p-vec/residual-before-svg.png]", ret3)
	}
	for _, id := range []string{"m-tea", "m-vis"} {
		s := readMistake(t, pg, id)
		if s.FigureImageKey != nil || s.FigureSvg == nil || *s.FigureSvg != svgV2 || s.FigureMode != "svg" {
			t.Fatalf("ModeRedrawSVG failed to set SVG and clear residual bitmap on %s: %+v", id, s)
		}
	}
	if s := readMistake(t, pg, "m-hid"); s.FigureSvg != nil || s.FigureImageKey != nil {
		t.Fatalf("ModeRedrawSVG leaked SVG to show_answers=false student mistake: %+v", s)
	}
}
