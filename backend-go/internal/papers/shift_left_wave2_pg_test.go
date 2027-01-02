package papers_test

import (
	"context"
	"crypto/md5" // #nosec G501 -- matches PostgreSQL md5(figure_svg) review hash
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPapersShiftLeftWave2ContractsPG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_sl2", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_sl2", "student", "StrongPass!1234")
	cookie := f.login("teacher_sl2", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	paperID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		 VALUES ($1, 't1', 'ShiftLeft Wave2 试卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'library', $2, $2)`,
		paperID, now,
	); err != nil {
		t.Fatal(err)
	}

	const svgA = `<svg viewBox="0 0 120 120"><line x1="10" y1="10" x2="110" y2="110"/></svg>`
	sumA := md5.Sum([]byte(svgA)) // #nosec G401
	hashA := hex.EncodeToString(sumA[:])

	// 1. Seed question with 0022/0036 metadata (difficulty, assessment_source, reviewed_svg_hash,
	//    has_answer_conflict, math_witness_status, merge_diagnostics) and verify:
	//    - GET /papers/{id} projects readiness with blockers when conflict/unreviewed SVG present
	//    - fork_variant preserves 0022/0036 columns (no silent wipe in UpsertQuestion)
	qForkID, slotForkID := uuid.NewString(), uuid.NewString()
	diagJSON := `[{"scope":"stem","kept":"x=2","candidate":"x=-2","pages":[2]}]`
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			answer_latex, analysis_latex, answer_source, figure_kind, figure_svg,
			usage_count, created_at, updated_at,
			difficulty, assessment_source, reviewed_svg_hash,
			has_answer_conflict, math_witness_status, merge_diagnostics
		) VALUES (
			$1, 't1', 'candidate', '数学', 'written', 5, '如图求线段长度',
			'x=2', '初版解析', 'ai_generated', 'geometry', $2,
			1, $3, $3,
			'hard', 'midterm_2026', $4,
			true, 'falsified', $5::jsonb
		)`,
		qForkID, svgA, now, hashA, diagJSON,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, source_page, created_at, updated_at)
		 VALUES ($1, $2, $3, 't1', 0, '1', 5, 3, $4, $4)`,
		slotForkID, paperID, qForkID, now,
	); err != nil {
		t.Fatal(err)
	}

	// GET /papers/{id} projects sourcePage, poolStatus, and readiness blockers.
	getRec := f.doJSON(http.MethodGet, "/papers/"+paperID, nil, cookie)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET paper failed: %d %s", getRec.Code, getRec.Body.String())
	}
	detail := decodeBody[papers.PaperDetailView](t, getRec)
	if len(detail.Questions) != 1 {
		t.Fatalf("expected 1 question, got %d", len(detail.Questions))
	}
	q0 := detail.Questions[0]
	if q0.SourcePage == nil || *q0.SourcePage != 3 {
		t.Fatalf("expected sourcePage=3, got %v", q0.SourcePage)
	}
	if q0.Readiness == nil || q0.Readiness.CanConfirmAnswer || q0.Readiness.CanVerify || q0.Readiness.CanAssemble {
		t.Fatalf("expected readiness to block conflict+falsified question, got %+v", q0.Readiness)
	}

	// Blindly confirming answerSource="teacher" without editing answer/analysis must 409!
	if r := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+slotForkID, map[string]any{
		"answerSource": "teacher",
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("blind teacher confirm with structured conflict+falsified must 409, got %d %s", r.Code, r.Body.String())
	}

	// Fork variant (edit stem only) MUST preserve difficulty, assessment_source, reviewed_svg_hash,
	// has_answer_conflict, math_witness_status, and merge_diagnostics!
	forkRec := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+slotForkID, map[string]any{
		"editMode":  "fork_variant",
		"stemLatex": "如图求线段 AB 长度（变式）",
	}, cookie)
	if forkRec.Code != http.StatusOK {
		t.Fatalf("fork_variant failed: %d %s", forkRec.Code, forkRec.Body.String())
	}
	forked := decodeBody[papers.PaperQuestionView](t, forkRec)
	if forked.QuestionID == nil || *forked.QuestionID == qForkID {
		t.Fatalf("expected new forked question id, got %v", forked.QuestionID)
	}
	var gotDiff, gotAssess, gotRevHash, gotSvg *string
	var gotConflict bool
	var gotMW, gotDiag string
	if err := f.pg.Pool.QueryRow(ctx,
		`SELECT difficulty, assessment_source, figure_svg, reviewed_svg_hash, has_answer_conflict, math_witness_status, merge_diagnostics::text
		 FROM questions WHERE id=$1`, *forked.QuestionID,
	).Scan(&gotDiff, &gotAssess, &gotSvg, &gotRevHash, &gotConflict, &gotMW, &gotDiag); err != nil {
		t.Fatal(err)
	}
	if gotDiff == nil || *gotDiff != "hard" || gotAssess == nil || *gotAssess != "midterm_2026" {
		t.Fatalf("fork lost 0022 columns: difficulty=%v assessment_source=%v", gotDiff, gotAssess)
	}
	if gotSvg == nil || gotRevHash == nil || !gotConflict || gotMW != "falsified" || (!strings.Contains(gotDiag, `"kept": "x=2"`) && !strings.Contains(gotDiag, `"kept":"x=2"`)) {
		t.Fatalf("fork lost 0036 columns: svg=%v hash=%v conflict=%v mw=%q diag=%s", gotSvg, gotRevHash, gotConflict, gotMW, gotDiag)
	}
	forkSum := md5.Sum([]byte(*gotSvg)) // #nosec G401
	if *gotRevHash != hex.EncodeToString(forkSum[:]) {
		t.Fatalf("fork reviewed_svg_hash mismatch: got %q want %q (orig %q)", *gotRevHash, hex.EncodeToString(forkSum[:]), hashA)
	}

	// 2. Unreviewed AI SVG cannot skip vector review into verified; vectorReviewed=true promotes to verified.
	qUnrevID, slotUnrevID := uuid.NewString(), uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			answer_latex, analysis_latex, answer_source, figure_kind, figure_svg,
			usage_count, created_at, updated_at
		) VALUES (
			$1, 't1', 'candidate', '数学', 'written', 5, '如图求角度',
			'60°', 'AI 解析', 'ai_generated', 'geometry', $2,
			1, $3, $3
		)`,
		qUnrevID, svgA, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, 't1', 1, '2', 5, $4, $4)`,
		slotUnrevID, paperID, qUnrevID, now,
	); err != nil {
		t.Fatal(err)
	}
	confirmNoVec := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+slotUnrevID, map[string]any{
		"answerSource": "teacher",
	}, cookie)
	if confirmNoVec.Code != http.StatusOK {
		t.Fatalf("confirm answer without vector review failed: %d %s", confirmNoVec.Code, confirmNoVec.Body.String())
	}
	unrevView := decodeBody[papers.PaperQuestionView](t, confirmNoVec)
	if unrevView.PoolStatus != "candidate" {
		t.Fatalf("unreviewed AI SVG must stay candidate even after teacher answer confirm, got %q", unrevView.PoolStatus)
	}
	if unrevView.Readiness == nil || unrevView.Readiness.CanVerify || unrevView.Readiness.CanAssemble {
		t.Fatalf("unreviewed AI SVG readiness must block verify/assemble, got %+v", unrevView.Readiness)
	}
	confirmWithVec := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+slotUnrevID, map[string]any{
		"vectorReviewed": true,
	}, cookie)
	if confirmWithVec.Code != http.StatusOK {
		t.Fatalf("vectorReviewed=true failed: %d %s", confirmWithVec.Code, confirmWithVec.Body.String())
	}
	revView := decodeBody[papers.PaperQuestionView](t, confirmWithVec)
	if revView.PoolStatus != "verified" || revView.Readiness == nil || !revView.Readiness.CanAssemble {
		t.Fatalf("expected verified+canAssemble after vectorReviewed=true, got status=%q readiness=%+v", revView.PoolStatus, revView.Readiness)
	}

	// 3. Merge with legacy ai_unverified / ai_generated MUST normalize to ai_generated (never ghost ai_unverified).
	qMergeID, slotMergeID := uuid.NewString(), uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			answer_latex, analysis_latex, answer_source, figure_kind, usage_count, created_at, updated_at
		) VALUES (
			$1, 't1', 'candidate', '数学', 'written', 5, '求解方程 $x+1=3$',
			'2', '解析', 'ai_generated', 'none', 1, $2, $2
		)`,
		qMergeID, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, 't1', 2, '3', 5, $4, $4)`,
		slotMergeID, paperID, qMergeID, now,
	); err != nil {
		t.Fatal(err)
	}
	mergeRec := f.doJSON(http.MethodPost, "/papers/"+paperID+"/questions/merge", map[string]any{
		"questionIds": []string{slotUnrevID, slotMergeID},
	}, cookie)
	if mergeRec.Code != http.StatusOK {
		t.Fatalf("merge failed: %d %s", mergeRec.Code, mergeRec.Body.String())
	}
	mergedView := decodeBody[papers.PaperQuestionView](t, mergeRec)
	if mergedView.AnswerSource != "ai_generated" {
		t.Fatalf("merged answerSource must be ai_generated (never ai_unverified), got %q", mergedView.AnswerSource)
	}

	// 4. mistakesync delegation in papers errata enforces show_answers=false guard on student mistakes.
	clsID, batchID, subID, resID, sMisID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '一班', '620001', $2)`, []any{clsID, now}},
		{`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, 's1', $3)`, []any{uuid.NewString(), clsID, now}},
		{`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '保密批次', $2, $3, true, false, $4)`, []any{batchID, clsID, paperID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '甲', '[]'::jsonb, 'done', $3, $3)`, []any{subID, batchID, now}},
		{`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, []any{resID, subID, slotForkID, *forked.QuestionID, now}},
		{`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, question_result_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, 's1', $2, $3, $4, '生错题', 'old', '', $5, $5)`, []any{sMisID, slotForkID, *forked.QuestionID, resID, now}},
	} {
		if _, err := f.pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed show_answers=false context: %v", err)
		}
	}
	errataRec := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+slotForkID, map[string]any{
		"answerLatex":   "x=3",
		"analysisLatex": "机密官方解析",
		"answerSource":  "teacher",
	}, cookie)
	if errataRec.Code != http.StatusOK {
		t.Fatalf("errata resolve conflict failed: %d %s", errataRec.Code, errataRec.Body.String())
	}
	var studentAna string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, sMisID).Scan(&studentAna)
	if studentAna != "" {
		t.Fatalf("mistakesync show_answers=false violated: student mistake leaked analysis %q", studentAna)
	}
}
