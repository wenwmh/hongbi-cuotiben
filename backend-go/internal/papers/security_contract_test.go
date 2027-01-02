package papers_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func tinyPNGBase64() string {
	// Valid minimal 1x1 PNG bytes
	raw := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func TestCreateQuestionSecurityPartsZodAndSVG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_sec", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_sec", "StrongPass!1234")

	now := time.Date(2026, 5, 2, 0, 0, 0, 0, time.UTC)
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 VALUES ('p-sec-1', 't1', '安全测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`, now)
	if err != nil {
		t.Fatalf("seed paper: %v", err)
	}

	// 1. Reject client-injected figureImageKey in structuredOptions & parts (R1-P0-1)
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"option-idor", map[string]any{
			"no": "1", "kind": "choice", "stemLatex": "probe",
			"structuredOptions": []map[string]any{{"key": "A", "contentLatex": "x", "figureImageKey": "mistakes/victim/corrections/1.png"}},
		}},
		{"part-idor", map[string]any{
			"no": "1", "kind": "written", "stemLatex": "probe", "maxScore": 4,
			"parts": []map[string]any{{"id": "pt1", "partNo": "(1)", "maxScore": 4, "stemLatex": "sub", "figureImageKey": "originals/paper/victim/1.pdf"}},
		}},
		{"part-option-idor", map[string]any{
			"no": "1", "kind": "written", "stemLatex": "probe", "maxScore": 4,
			"parts": []map[string]any{{
				"id": "pt1", "partNo": "(1)", "kind": "choice", "maxScore": 4, "stemLatex": "sub",
				"structuredOptions": []map[string]any{{"key": "A", "contentLatex": "a", "figureImageKey": "submissions/victim/1.jpg"}},
			}},
		}},
	} {
		rec := f.doJSON(http.MethodPost, "/papers/p-sec-1/questions", tc.body, cookie)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d %s", tc.name, rec.Code, rec.Body.String())
		}
	}

	// 2. Omitting parts MUST persist exact '[]'::jsonb (NOT 'null') in both questions & paper_questions (R2-P0-1)
	recNoParts := f.doJSON(http.MethodPost, "/papers/p-sec-1/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "无小问单题",
	}, cookie)
	if recNoParts.Code != http.StatusCreated {
		t.Fatalf("create simple question failed: %d %s", recNoParts.Code, recNoParts.Body.String())
	}
	q1 := decodeBody[papers.PaperQuestionView](t, recNoParts)
	var rawQParts, rawPQParts string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT parts::text FROM questions WHERE id = $1`, *q1.QuestionID).Scan(&rawQParts); err != nil {
		t.Fatalf("query questions.parts: %v", err)
	}
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT parts::text FROM paper_questions WHERE id = $1`, q1.ID).Scan(&rawPQParts); err != nil {
		t.Fatalf("query paper_questions.parts: %v", err)
	}
	if rawQParts != "[]" || rawPQParts != "[]" {
		t.Fatalf("expected raw PG JSONB '[]', got questions.parts=%s paper_questions.parts=%s", rawQParts, rawPQParts)
	}

	// 3. Parts SVG XSS sanitization & Node Zod strictObject defaults on POST & PATCH (R1-P0-1 + R2-P0-1)
	xssSVG := `<svg onload="alert(1)" viewBox="0 0 10 10"><script>alert(2)</script><circle cx="5" cy="5" r="4"/></svg>`
	recParts := f.doJSON(http.MethodPost, "/papers/p-sec-1/questions", map[string]any{
		"no": "2", "kind": "written", "maxScore": 10, "stemLatex": "复合题干",
		"parts": []map[string]any{
			{
				"id": "p1", "partNo": "(1)", "maxScore": 4, "stemLatex": "第一问",
				"figureSvg": xssSVG,
				"structuredOptions": []map[string]any{
					{"key": "A", "contentLatex": "选项A", "figureSvg": xssSVG},
				},
			},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "第二问"},
		},
	}, cookie)
	if recParts.Code != http.StatusCreated {
		t.Fatalf("create composite question failed: %d %s", recParts.Code, recParts.Body.String())
	}
	q2 := decodeBody[papers.PaperQuestionView](t, recParts)
	var persistedParts string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT parts::text FROM questions WHERE id = $1`, *q2.QuestionID).Scan(&persistedParts); err != nil {
		t.Fatalf("query persisted parts: %v", err)
	}
	if strings.Contains(persistedParts, "script") || strings.Contains(persistedParts, "onload") {
		t.Fatalf("XSS payload leaked into PG JSONB: %s", persistedParts)
	}
	var parsedParts []map[string]any
	if err := json.Unmarshal([]byte(persistedParts), &parsedParts); err != nil || len(parsedParts) != 2 {
		t.Fatalf("unmarshal persisted parts failed: %v %s", err, persistedParts)
	}
	if parsedParts[1]["kind"] != "written" || parsedParts[1]["optionLayout"] != "auto" {
		t.Fatalf("missing Zod defaults on part[1]: %+v", parsedParts[1])
	}
	if _, ok := parsedParts[1]["structuredOptions"].([]any); !ok {
		t.Fatalf("expected structuredOptions array, got %T", parsedParts[1]["structuredOptions"])
	}
	if _, ok := parsedParts[1]["rubric"].([]any); !ok {
		t.Fatalf("expected rubric array, got %T", parsedParts[1]["rubric"])
	}

	// 4. Zod boundary rejections (R1-P2-1 + R2-P1-5)
	for _, bad := range []map[string]any{
		{"no": "3", "stemLatex": "x", "answerSource": "hacked"},
		{"no": "3", "stemLatex": "x", "figureKind": "hacked"},
		{"no": "3", "stemLatex": "x", "figureMode": "hacked"},
		{"no": "3", "stemLatex": "x", "optionLayout": "hacked"},
		{"no": "3", "stemLatex": "x", "maxScore": -1},
		{"no": "3", "stemLatex": "x", "answerLatex": "bad\x00nul"},
		{"no": "3", "stemLatex": "x", "diagramSpec": []int{1, 2, 3}},
	} {
		rec := f.doJSON(http.MethodPost, "/papers/p-sec-1/questions", bad, cookie)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for bad payload %+v, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}
	recNegAssem := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title": "坏分值卷", "subject": "数学",
		"items": []map[string]any{{"questionId": *q2.QuestionID, "partScoresOverride": map[string]float64{"p1": -2, "p2": 12}}},
	}, cookie)
	if recNegAssem.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for negative partScoresOverride in assemble, got %d %s", recNegAssem.Code, recNegAssem.Body.String())
	}
}

func TestCrossStackHashParityAndZeroCopyAdd(t *testing.T) {
	// 1. Fingerprint parity with Node.js packages/schema/src/fingerprint.ts golden vector (R2-P0-2)
	optSVG := `<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"></circle></svg>`
	partSVG := `<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"></rect></svg>`
	gotFP := papers.ComputeQuestionFingerprint(
		"choice",
		"已知 $x < 0$ 且 $a > b$",
		[]papers.StructuredOption{
			{Key: "A", ContentLatex: "x < 1 & y > 2", FigureSvg: &optSVG},
			{Key: "B", ContentLatex: "x > 1"},
		},
		nil,
		[]papers.QuestionPart{
			{ID: "pt1", PartNo: "(1)", Kind: "written", StemLatex: "证明 a < b & b < c", FigureSvg: &partSVG},
		},
	)
	const wantFP = "sha256:3aef302a8de77335cdbdb256a84fbe4f5e56dabfdc599743a0b3d836b18e2630"
	if gotFP != wantFP {
		t.Fatalf("ComputeQuestionFingerprint drift:\ngot:  %s\nwant: %s", gotFP, wantFP)
	}

	// 2. computeQuestionVersion parity with Node.js apps/api/src/questions.ts golden vector over PG16 JSONB
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_hash", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_hash", "StrongPass!1234")

	createdAt := time.Date(2026, 5, 2, 0, 0, 0, 0, time.UTC)
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 VALUES ('p-hash-1', 't1', '哈希对拍卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`, createdAt)
	if err != nil {
		t.Fatalf("seed paper: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			options_json, structured_options, option_layout, parts, answer_latex, analysis_latex,
			answer_source, figure_kind, diagram_spec, figure_svg, figure_mode, knowledge_points, rubric,
			content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at
		) VALUES (
			'q-hash-1', 't1', 'verified', '数学', 'written', 5,
			'已知 $x < 0$ 且 $a > b$，\begin{aligned} x &= 1 \end{aligned}',
			'[]'::jsonb, '[]'::jsonb, 'auto', '[]'::jsonb,
			'$x < 1 & y > 2$', '由 $a < b$ 得证',
			'teacher', 'geometry', '{"z": 1, "aa": "a<b&c>d"}'::jsonb,
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0"></path></svg>',
			'svg', '["不等式"]'::jsonb, '[{"id":"r1","step":"写出 x < 0 & y > 0","points":5,"rule":""}]'::jsonb,
			'sha256:test', 0, 'norm', '', $1, $1
		)`, createdAt)
	if err != nil {
		t.Fatalf("seed hash question: %v", err)
	}

	const nodeVersionSHA256 = "3c22da51200d459407a083c976bcd49f742d0ff1e07b50494c99611359087527"
	rec := f.doJSON(http.MethodPost, "/papers/p-hash-1/questions", map[string]any{
		"questionId":      "q-hash-1",
		"questionVersion": nodeVersionSHA256,
		"no":              "1",
		"maxScore":        5,
	}, cookie)
	if rec.Code != http.StatusCreated {
		t.Fatalf("zero-copy pool ref failed with Node golden version (expected 201, got %d): %s", rec.Code, rec.Body.String())
	}
}

func TestForkVariantRubricOverrideIndexAndDirectDedup(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_p1", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_p1", "StrongPass!1234")

	now := time.Date(2026, 5, 2, 0, 0, 0, 0, time.UTC)
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 VALUES ('p-a', 't1', '卷A', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1),
		        ('p-empty', 't1', '空卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`, now)
	if err != nil {
		t.Fatalf("seed papers: %v", err)
	}

	// 1. fork_variant composite maxScore conservation (R2-P1-1)
	recC := f.doJSON(http.MethodPost, "/papers/p-a/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "复合原题", "answerSource": "teacher",
		"parts": []map[string]any{
			{"id": "pt1", "partNo": "(1)", "maxScore": 4, "stemLatex": "问1"},
			{"id": "pt2", "partNo": "(2)", "maxScore": 6, "stemLatex": "问2"},
		},
		"rubric": []map[string]any{{"id": "r1", "step": "原采分点", "points": 10, "rule": ""}},
	}, cookie)
	if recC.Code != http.StatusCreated {
		t.Fatalf("create composite failed: %d %s", recC.Code, recC.Body.String())
	}
	pq1 := decodeBody[papers.PaperQuestionView](t, recC)
	recFork := f.doJSON(http.MethodPatch, "/papers/p-a/questions/"+pq1.ID, map[string]any{
		"editMode": "fork_variant", "maxScore": 15,
	}, cookie)
	if recFork.Code != http.StatusOK {
		t.Fatalf("fork_variant failed: %d %s", recFork.Code, recFork.Body.String())
	}
	forked := decodeBody[papers.PaperQuestionView](t, recFork)
	sumParts := 0.0
	for _, p := range forked.Parts {
		sumParts += p.MaxScore
	}
	if forked.MaxScore != 15 || sumParts != 15 {
		t.Fatalf("fork_variant broke composite score invariant: maxScore=%v sum(parts)=%v parts=%+v", forked.MaxScore, sumParts, forked.Parts)
	}

	// 2. Shared pool question rubricOverride isolation (R2-P1-2)
	recAssem := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title": "卷B", "subject": "数学",
		"items": []map[string]any{{"questionId": *forked.QuestionID, "no": "1"}},
	}, cookie)
	if recAssem.Code != http.StatusCreated {
		t.Fatalf("assemble paper B failed: %d %s", recAssem.Code, recAssem.Body.String())
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`UPDATE paper_items SET rubric_override = '[{"id":"ov1","step":"旧单卷覆写","points":15,"rule":""}]'::jsonb WHERE id = $1`, forked.ID)
	if err != nil {
		t.Fatalf("seed rubric_override: %v", err)
	}
	recRub := f.doJSON(http.MethodPatch, "/paper-questions/"+forked.ID, map[string]any{
		"rubric": []map[string]any{{"id": "ov2", "step": "新单卷覆写", "points": 15, "rule": ""}},
	}, cookie)
	if recRub.Code != http.StatusOK {
		t.Fatalf("patch rubric failed: %d %s", recRub.Code, recRub.Body.String())
	}
	var poolRubric, itemRubricOver string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT rubric::text FROM questions WHERE id = $1`, *forked.QuestionID).Scan(&poolRubric)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT rubric_override::text FROM paper_items WHERE id = $1`, forked.ID).Scan(&itemRubricOver)
	if strings.Contains(poolRubric, "新单卷覆写") || !strings.Contains(itemRubricOver, "新单卷覆写") {
		t.Fatalf("rubricOverride isolation broken: pool=%s itemOverride=%s", poolRubric, itemRubricOver)
	}

	// 3. POST /api/papers/{id}/index all=false/true & empty [] (R2-P1-3)
	recIdxEmpty := f.doJSON(http.MethodPost, "/papers/p-empty/index", map[string]any{"all": false}, cookie)
	if recIdxEmpty.Code != http.StatusAccepted {
		t.Fatalf("index empty failed: %d %s", recIdxEmpty.Code, recIdxEmpty.Body.String())
	}
	var emptyArgs string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT args::text FROM river_job WHERE kind = 'index_vectors' ORDER BY id DESC LIMIT 1`).Scan(&emptyArgs)
	if !strings.Contains(emptyArgs, `"questionIds": []`) && !strings.Contains(emptyArgs, `"questionIds":[]`) {
		t.Fatalf("expected non-null empty questionIds array, got %s", emptyArgs)
	}
	recIdxAll := f.doJSON(http.MethodPost, "/papers/p-a/index", map[string]any{"all": true}, cookie)
	if recIdxAll.Code != http.StatusAccepted {
		t.Fatalf("index all=true failed: %d %s", recIdxAll.Code, recIdxAll.Body.String())
	}
	var allArgs string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT args::text FROM river_job WHERE kind = 'index_vectors' ORDER BY id DESC LIMIT 1`).Scan(&allArgs)
	if !strings.Contains(allArgs, `"all": true`) && !strings.Contains(allArgs, `"all":true`) {
		t.Fatalf("expected all:true in river job args, got %s", allArgs)
	}

	// 4. Direct create with optionsJson + optionFigureImages & fingerprint+image dedup (R2-P1-4)
	pngB64 := tinyPNGBase64()
	recOpt1 := f.doJSON(http.MethodPost, "/papers/p-a/questions", map[string]any{
		"no": "2", "kind": "choice", "maxScore": 3, "stemLatex": "下列图像正确的是",
		"optionsJson":        []string{"A. 图1", "B. 图2"},
		"answerLatex":        "A",
		"answerSource":       "teacher",
		"figureImage":        map[string]any{"mime": "image/png", "data": pngB64},
		"optionFigureImages": []map[string]any{{"optionKey": "A", "mime": "image/png", "data": pngB64}},
	}, cookie)
	if recOpt1.Code != http.StatusCreated {
		t.Fatalf("direct create with optionsJson+optImg failed: %d %s", recOpt1.Code, recOpt1.Body.String())
	}
	createdOpt := decodeBody[papers.PaperQuestionView](t, recOpt1)
	if len(createdOpt.StructuredOptions) != 2 || createdOpt.StructuredOptions[0].FigureImageKey == nil || *createdOpt.StructuredOptions[0].FigureImageKey == "" {
		t.Fatalf("expected option A figureImageKey mounted from optionsJson, got %+v", createdOpt.StructuredOptions)
	}
	// Duplicate direct create in p-empty MUST reuse the verified pool question!
	recOpt2 := f.doJSON(http.MethodPost, "/papers/p-empty/questions", map[string]any{
		"no": "1", "kind": "choice", "maxScore": 3, "stemLatex": "下列图像正确的是",
		"optionsJson":        []string{"A. 图1", "B. 图2"},
		"answerLatex":        "A",
		"answerSource":       "teacher",
		"figureImage":        map[string]any{"mime": "image/png", "data": pngB64},
		"optionFigureImages": []map[string]any{{"optionKey": "A", "mime": "image/png", "data": pngB64}},
	}, cookie)
	if recOpt2.Code != http.StatusCreated {
		t.Fatalf("duplicate direct create failed: %d %s", recOpt2.Code, recOpt2.Body.String())
	}
	reusedOpt := decodeBody[papers.PaperQuestionView](t, recOpt2)
	if reusedOpt.QuestionID == nil || *reusedOpt.QuestionID != *createdOpt.QuestionID {
		t.Fatalf("expected direct create to reuse verified pool question %s, got %v", *createdOpt.QuestionID, reusedOpt.QuestionID)
	}
}
