package grader

import (
	"context"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func masteryResponse(raw any) AskFunc {
	return func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		data, err := req.Validate(raw)
		return &agent.RunResult{Data: data}, err
	}
}

func TestUnscoredAnchorAndReconcile(t *testing.T) {
	pages := []agent.PageImage{{Page: 1}}
	qs, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		Pages: pages, Ask: masteryResponse(map[string]any{"questions": []any{
			map[string]any{"no": "1", "rubric": []any{map[string]any{"step": "求解", "points": 5}}},
			map[string]any{"no": "2", "maxScore": 0},
			map[string]any{"no": "3", "maxScore": 8},
		}}),
	})
	if err != nil || len(qs) != 3 || qs[0].MaxScore != 0 || len(qs[0].Rubric) != 0 || qs[1].MaxScore != 0 || qs[2].MaxScore != 8 {
		t.Fatalf("anchor %+v err %v", qs, err)
	}
	for _, verdict := range []string{"correct", "partial", "wrong", "blank"} {
		row := GradedQuestion{QuestionNo: "1", Page: 1, Verdict: verdict, Score: floatPtr(0), Status: "ok"}
		settled := CheckStandard(row, &StandardItem{No: "1"})
		if settled.Status != "ok" || settled.Verdict != verdict || settled.Score == nil || *settled.Score != 0 || settled.MaxScore != 0 {
			t.Errorf("unexpected mastery grade %+v", settled)
		}
		row.Status = "needs_review"
		if CheckStandard(row, &StandardItem{No: "1"}).Status != "needs_review" {
			t.Error("lost primary uncertainty")
		}
	}
	if ValidateScoreVerdictInvariant("partial", floatPtr(0), 5) == nil || ValidateScoreVerdictInvariant("wrong", floatPtr(1), 0) == nil {
		t.Fatal("invalid scores accepted")
	}
	parts := []GradedQuestion{
		{QuestionNo: "1(1)", Page: 1, Verdict: "correct", Score: floatPtr(0), Status: "ok"},
		{QuestionNo: "1(2)", Page: 1, Verdict: "wrong", Score: floatPtr(0), Status: "ok"},
	}
	std := StandardItem{No: "1", Parts: []StandardPartItem{{PartNo: "(1)"}, {PartNo: "(2)"}}}
	folded := CheckStandard(FoldFlatRowsIntoCompositeParent(std, parts), &std)
	if folded.Verdict != "partial" || folded.Status != "ok" {
		t.Fatalf("folded %+v", folded)
	}
}

func TestUnscoredGradeSubmission(t *testing.T) {
	input := GradingInput{
		Pages:     []agent.PageImage{{Page: 1}},
		Questions: []StandardItem{{No: "1"}, {No: "2"}},
		Ask: masteryResponse(map[string]any{"results": []any{
			map[string]any{"question_no": "1", "page": 1, "verdict": "partial", "score": 0, "max_score": 0, "needs_review": false},
			map[string]any{"question_no": "2", "page": 1, "verdict": "wrong", "score": 0, "max_score": 0, "needs_review": true},
		}}),
	}
	rows, err := GradeSubmission(context.Background(), input)
	if err != nil || len(rows) != 2 || rows[0].Status != "ok" || rows[0].Verdict != "partial" || !ShouldAdversarialRecheck(rows[0], &input.Questions[0]) || rows[1].Status != "needs_review" {
		t.Fatalf("mastery results: %+v, %v", rows, err)
	}
}

func TestMissingPageUsesActualSubmission(t *testing.T) {
	input := GradingInput{
		Pages:     []agent.PageImage{{Page: 1}, {Page: 3}},
		Questions: []StandardItem{{No: "1", Page: 1}, {No: "2", Page: 2}, {No: "3", Page: 3}, {No: "4", Page: 4}, {No: "5"}},
		Ask:       masteryResponse(map[string]any{"results": []any{}}),
	}
	rows, err := GradeSubmission(context.Background(), input)
	if err != nil || len(rows) != 5 {
		t.Fatalf("rows %v, err %v", rows, err)
	}
	for _, row := range rows {
		missing := row.QuestionNo == "2" || row.QuestionNo == "4"
		if row.Status != "needs_review" || row.Verdict != "review" || row.Score != nil || len(row.Pages) > 0 || row.HasIncompletePages != missing {
			t.Errorf("invalid pending result %+v", row)
		}
		if missing && !strings.Contains(row.Comment, "第 "+row.QuestionNo+" 页") || strings.Contains(row.Comment, "AI 漏判") == missing {
			t.Errorf("wrong omission reason %+v", row)
		}
	}
}

func TestReconcileRubricReviewPreservesTeachingComment(t *testing.T) {
	row := GradedQuestion{QuestionNo: "1", Score: floatPtr(0), MaxScore: 5, Verdict: "wrong", Status: "ok", Comment: "请检查单位。"}
	spec := StandardItem{No: "1", MaxScore: 5, Rubric: []RubricItem{{ID: "secret", Step: "过程", Points: 5}}}
	for _, composite := range []bool{false, true} {
		if composite {
			spec.Parts = []StandardPartItem{{PartNo: "(1)", MaxScore: 5, Rubric: spec.Rubric}}
			spec.Rubric = nil
			row.PartResults = []GradedPartResult{{PartNo: "(1)", Score: floatPtr(0), MaxScore: 5, Verdict: "wrong"}}
		}
		got := CheckStandard(row, &spec)
		if got.Status != "needs_review" || got.Comment != row.Comment {
			t.Errorf("internal diagnostics in comment %+v", got)
		}
	}
}

func TestRecheckReadingAndUnscoredVerdict(t *testing.T) {
	for _, tc := range []struct {
		primary, reading, reason, verdict string
		agree                             bool
	}{
		{"$x^{2} = 3\\,\\mathrm{cm}$", "x^2=3cm", "reading_diff", "partial", true},
		{"\\left(\\dfrac{1}{2}\\right)", "\\frac{1}{2}", "", "partial", true},
		{"（−4）", "-4", "", "partial", true},
		{"(1,2)", "[1,2)", "", "partial", false},
		{"x<2", "x\\le 2", "", "partial", false},
		{"-4", "4", "", "partial", false},
		{"2cm", "2m", "", "partial", false},
		{"(x+1)^2", "x+1^2", "", "partial", false},
		{"1 2", "12", "", "partial", false},
		{"x^{2}3", "x^23", "", "partial", false},
		{"3", "3", "missing_page", "partial", false},
		{"3", "3", "stroke_annotation", "partial", false},
		{"3", "3", "", "correct", false},
	} {
		rc, err := RecheckSingleQuestion(context.Background(), RecheckQuestionInput{
			QuestionNo: "1", Primary: RecheckPrimarySummary{Verdict: "partial", Score: floatPtr(0), StudentAnswerLatex: tc.primary, Status: "ok"},
			Ask: masteryResponse(map[string]any{"agreed": tc.reason != "reading_diff", "review_reason_code": tc.reason, "reading": tc.reading, "verdict": tc.verdict, "score": 0, "max_score": 0}),
		})
		if err != nil || rc.Agreed != tc.agree || (rc.Status == "agreed") != tc.agree || rc.Evidence.Reading != tc.reading {
			t.Errorf("case %+v: rc %+v err %v", tc, rc, err)
		}
	}
}

func TestRecheckLayoutOnlyPreservesUncertainty(t *testing.T) {
	for _, tc := range []struct {
		issue, comment string
		agree          bool
	}{
		{"仅 LaTeX 括号排版不同", "", true},
		{"括号模糊，疑似涂改", "", false},
		{"不能确认定义域", "", false},
		{"两式不等价", "", false},
		{"格式不规范，需扣分", "", false},
		{"仅排版不同", "格式错误", false},
		{"", "题目要求检查定义域", false},
		{"", "两式不等价", false},
		{"", "格式不规范", false},
		{"", "仅 LaTeX 排版不同", true},
		{"", "   ", true},
	} {
		var issues []string
		if tc.issue != "" {
			issues = append(issues, tc.issue)
		}
		rc, err := RecheckSingleQuestion(context.Background(), RecheckQuestionInput{
			QuestionNo: "1", ExpectedMaxScore: 4,
			Primary: RecheckPrimarySummary{Verdict: "correct", Score: floatPtr(4), StudentAnswerLatex: "x^{2}", Status: "ok"},
			Ask: masteryResponse(map[string]any{
				"agreed": false, "review_reason_code": "reading_diff", "issues": issues, "comment": tc.comment,
				"reading": "x^2", "verdict": "correct", "score": 4, "max_score": 4,
			}),
		})
		if err != nil || rc.Agreed != tc.agree || (len(rc.Issues) == 0) != tc.agree {
			t.Errorf("case %+v: %+v, %v", tc, rc, err)
		}
	}
}

func TestMasteryCompositeVerdictInvariant(t *testing.T) {
	for _, tc := range []struct {
		parent, first, second string
		valid                 bool
	}{
		{"correct", "wrong", "wrong", false},
		{"wrong", "correct", "wrong", false},
		{"partial", "blank", "blank", false},
		{"incorrect", "wrong", "wrong", true},
		{"partial", "correct", "wrong", true},
		{"correct", "correct", "correct", true},
		{"blank", "blank", "blank", true},
	} {
		parts := []GradedPartResult{
			{PartNo: "(1)", Score: floatPtr(0), Verdict: tc.first},
			{PartNo: "(2)", Score: floatPtr(0), Verdict: tc.second},
		}
		row := GradedQuestion{Score: floatPtr(0), Verdict: tc.parent, Status: "ok", PartResults: parts}
		violations := ValidateCompositePartResultsInvariant(row.Verdict, row.Score, row.MaxScore, parts)
		got := EnforceGradedQuestionInvariants(row)
		if tc.valid {
			if len(violations) != 0 || got.Status != "ok" || got.Verdict != tc.parent || got.Score == nil {
				t.Errorf("rejected %+v: %v %+v", tc, violations, got)
			}
		} else if len(violations) != 1 || violations[0].Code != "part_mastery_mismatch" || got.Status != "needs_review" || got.Verdict != "review" || got.Score != nil {
			t.Errorf("accepted %+v: %v %+v", tc, violations, got)
		}
	}
}

func TestMissingPagePersistencePG(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	_, err := pg.Pool.Exec(ctx, `
		INSERT INTO users(id,username,role,password_hash,prefs,created_at) VALUES ('t','teacher','teacher','x','{}',now());
		INSERT INTO papers(id,owner_id,title,source_files,page_count,status,created_at,updated_at)
			VALUES ('p','t','测试卷','[]',3,'done',now(),now());
		INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at) VALUES ('q','t','题干',now(),now());
		INSERT INTO paper_items(id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
			VALUES ('slot','p','q','t',0,'1',0,now(),now());
		INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key)
			VALUES ('dp','paper','p','p',3,100,100,'full','preview');
		INSERT INTO spatial_regions(id,document_page_id,target_type,target_id,bbox_norm)
			VALUES ('fig','dp','question_stem_figure','slot','[0,0,10,10]');
		INSERT INTO batches(id,owner_id,title,paper_id,recheck_mode,created_at) VALUES ('b','t','测试','p','smart',now());
		INSERT INTO submissions(id,batch_id,label,source_files,page_count,status,processing_token,created_at,updated_at)
			VALUES ('s','b','作业','[]',2,'grading','run',now(),now()), ('anchor','b','样卷','[]',3,'done',NULL,now(),now());
		INSERT INTO question_results(id,submission_id,order_index,question_no,page,pages,verdict,score,max_score,status,updated_at)
			VALUES ('res','anchor',0,'1',2,'[2]','correct',0,0,'ok',now());
	`)
	if err != nil {
		t.Fatal(err)
	}
	paper := "p"
	items, err := sqlcgen.New(pg.Pool).ListPaperQuestionsByPaperID(ctx, paper)
	if err != nil {
		t.Fatal(err)
	}
	worker := GradeSubmissionWorker{Deps: &WorkerDeps{Pool: pg.Pool}}
	saved, err := worker.persistGradedSubmissionTx(ctx, persistGradeInput{
		subID: "s", batchID: "b", procToken: "run", startedWithFormal: true, initPaperID: &paper,
		initStandards:      buildActiveStandards(true, items, nil),
		recheckAuditByNorm: map[string]RecheckAuditRecord{"1": {Status: RecheckAuditSkipped, Reason: "unlocated_missed"}},
	})
	if err != nil || saved == nil || saved.Submission.NeedsReviewCount != 1 {
		t.Fatalf("persist: %+v %v", saved, err)
	}
	var comment, reason, audit string
	err = pg.Pool.QueryRow(ctx, `SELECT comment,review_evidence->>'reason',recheck_reason FROM question_results
		WHERE submission_id='s' AND verdict='review' AND score IS NULL AND status='needs_review'`).Scan(&comment, &reason, &audit)
	if err != nil || reason != "missing_page" || audit != "incomplete_pages" || !strings.Contains(comment, "第 3 页") {
		t.Fatalf("stored omission: %s %s %s %v", comment, reason, audit, err)
	}

	tx, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	b := sqlcgen.Batch{ID: "b", DraftStandard: []byte(`{"status":"ready","sourceSubmissionId":"anchor"}`)}
	standards := []StandardItem{{No: "1"}, {No: "2"}}
	if err := loadStandardPages(ctx, tx, b, false, standards); err != nil || standards[0].Page != 2 || standards[1].Page != 0 {
		t.Fatalf("draft pages: %+v %v", standards, err)
	}
}

func TestMissingPageLegacyPlaceholder(t *testing.T) {
	for _, comment := range []string{"AI 漏判本题，请人工核对", "未检测到第 3 页答卷（疑似缺页未交），请核对或要求补拍"} {
		if !IsUnlocatedMissedResult(nil, false, nil, nil, "review", []int{1}, comment) ||
			IsUnlocatedMissedResult(nil, true, nil, nil, "review", []int{1}, comment) ||
			IsUnlocatedMissedResult(nil, false, floatPtr(300), nil, "review", []int{1}, comment) {
			t.Errorf("placeholder detection: %s", comment)
		}
	}
}
