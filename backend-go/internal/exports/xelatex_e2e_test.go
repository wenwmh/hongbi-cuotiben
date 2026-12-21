package exports_test

import (
	"context"
	"encoding/json"
	"image/color"
	"net/http"
	"strings"
	"testing"
	"time"
)

const m0aSampleTikZ = `\begin{tikzpicture}[scale=1, line width=0.8pt]
  \definecolor{hbcol2563EB}{HTML}{2563EB}
  \coordinate (A) at (0,0);
  \coordinate (B) at (4,0);
  \coordinate (C) at (2,3);
  \draw[draw=hbcol2563EB,line width=0.8pt] (A) -- (B) -- (C) -- cycle;
  \fill (A) circle (1.6pt);
  \fill (B) circle (1.6pt);
  \fill (C) circle (1.6pt);
  \node[draw,circle,inner sep=0.8pt,font=\scriptsize] at (0,-0.35) {1};
  \node[draw,circle,inner sep=0.8pt,font=\scriptsize] at (4,-0.35) {2};
  \node[draw,circle,inner sep=0.8pt,font=\scriptsize] at (2,3.35) {3};
  \node[font=\footnotesize,inner sep=1pt] at (2,-0.55) {边\tikz[baseline=-0.6ex,every path/.style={},every node/.style={}]\node[draw,fill=none,circle,solid,line width=0.4pt,inner sep=0.8pt,font=\normalfont\scriptsize,anchor=center]{1};与中文标签 $P_{12}$};
\end{tikzpicture}`

const cleanOptionSVG = `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60" viewBox="0 0 80 60"><rect x="4" y="4" width="72" height="52" fill="#EFF5FF" stroke="#1D4ED8" stroke-width="2"/><circle cx="40" cy="30" r="14" fill="#2563EB"/></svg>`

func TestXeLaTeXEndToEndPaperAndWorksheetCompilationGate(t *testing.T) {
	f := newExportFixture(t)
	ctx := context.Background()
	now := time.Date(2026, 4, 20, 8, 0, 0, 0, time.UTC)

	f.seedUser("t1", "teacher_tex", "teacher", "Passw0rd!23")
	cookie := f.loginAs("teacher_tex", "Passw0rd!23")

	// Seed real PNG, JPEG, WebP figures in storage
	f.putAsset("papers/p1/fig_png.png", makePNGBytes(t, 120, 80, color.RGBA{30, 90, 200, 255}))
	f.putAsset("papers/p1/fig_jpg.jpg", makeJPEGBytes(t, 120, 80, color.RGBA{200, 80, 40, 255}))
	f.putAsset("papers/p1/fig_webp.webp", makeWebPBytes(t, 120, 80, color.RGBA{40, 160, 90, 255}))
	f.putAsset("papers/p1/opt_a.png", makePNGBytes(t, 80, 60, color.RGBA{10, 120, 180, 255}))
	f.putAsset("papers/p1/opt_b.jpg", makeJPEGBytes(t, 80, 60, color.RGBA{180, 60, 10, 255}))
	f.putAsset("papers/p1/opt_c.webp", makeWebPBytes(t, 80, 60, color.RGBA{60, 150, 60, 255}))
	f.putAsset("papers/p1/part2_fig.webp", makeWebPBytes(t, 100, 70, color.RGBA{120, 40, 180, 255}))

	// Seed paper + SSOT questions + paper_items (no paper_questions needed for SSOT!)
	_, err := f.pg.Pool.Exec(ctx, `
		INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at)
		VALUES ('p1', 't1', '2026春季数学期中全要素测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 2, 'done', '', 'STALE_FULL_LATEX_SHOULD_NOT_BE_USED', 'library', $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert paper: %v", err)
	}

	// Q1: M0-A TikZ geometry figure with circled numbers + Chinese labels
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, figure_kind, figure_tikz, figure_caption, figure_mode, created_at, updated_at)
		VALUES ('q1', 't1', 'verified', '数学', 'written', 10,
			'如图，在 $\triangle ABC$ 中，点 ①②③ 满足 $\angle A = 60^\circ$，求边长。',
			'$2\sqrt{3}$', '由正弦定理与勾股定理可得。', 'official',
			'geometry', $1, '几何示意配图 ①', 'auto', $2, $2)
	`, m0aSampleTikZ, now)
	if err != nil {
		t.Fatalf("insert q1: %v", err)
	}

	// Q2: 4-option graphic choice (A=PNG, B=JPEG, C=WebP, D=SVG->PNG) + stem WebP original crop
	sOptsQ2, _ := json.Marshal([]map[string]any{
		{"key": "A", "contentLatex": "图形A", "figureImageKey": "papers/p1/opt_a.png", "figureSvg": nil},
		{"key": "B", "contentLatex": "图形B", "figureImageKey": "papers/p1/opt_b.jpg", "figureSvg": nil},
		{"key": "C", "contentLatex": "图形C", "figureImageKey": "papers/p1/opt_c.webp", "figureSvg": nil},
		{"key": "D", "contentLatex": "图形D", "figureImageKey": nil, "figureSvg": cleanOptionSVG},
	})
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, structured_options, option_layout, answer_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q2', 't1', 'verified', '数学', 'choice', 4,
			'如图所示，下列四个选项中正确的是（ ）。',
			$1::jsonb, 'inline-4', 'C', '选项 C 符合对称性要求。', 'official',
			'illustration', 'papers/p1/fig_webp.webp', 'image', $2, $2)
	`, string(sOptsQ2), now)
	if err != nil {
		t.Fatalf("insert q2: %v", err)
	}

	// Q3: Un-redrawn PNG + JPEG fallback test (with figure_image_key PNG)
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q3', 't1', 'verified', '数学', 'fill', 5,
			'观察下图并填空：$x = \underline{\hspace{2cm}}$。',
			'$x = 42$', '直接读取横坐标。', 'official',
			'illustration', 'papers/p1/fig_png.png', 'image', $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert q3: %v", err)
	}

	// Q4: Composite multi-part question with part 1 answer literally "0" (must NOT be swallowed!),
	// part 2 WebP figure, and duplicated parent answer that must be deduped!
	partsQ4, _ := json.Marshal([]map[string]any{
		{
			"id": "p4_1", "partNo": "1", "kind": "fill", "maxScore": 4,
			"stemLatex": "求 $f(0)$ 的值；", "structuredOptions": []any{}, "optionLayout": "auto",
			"answerLatex": "0", "analysisLatex": "代入 $x=0$ 得 $f(0)=0$。", "rubric": []any{},
			"figureSvg": nil, "figureImageKey": nil,
		},
		{
			"id": "p4_2", "partNo": "2", "kind": "written", "maxScore": 8,
			"stemLatex": "结合小问配图求单调递增区间。", "structuredOptions": []any{}, "optionLayout": "auto",
			"answerLatex": `$(0, +\infty)$`, "analysisLatex": "导数在正半轴恒大于零。", "rubric": []any{},
			"figureSvg": nil, "figureImageKey": "papers/p1/part2_fig.webp",
		},
	})
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q4', 't1', 'verified', '数学', 'written', 12,
			E'已知函数 $f(x) = x^2$。\n(1) 求 $f(0)$ 的值；\n(2) 结合小问配图求单调递增区间。',
			$1::jsonb, '(1) 0；(2) $(0, +\infty)$', '', 'official',
			'illustration', 'papers/p1/fig_jpg.jpg', 'image', $2, $2)
	`, string(partsQ4), now)
	if err != nil {
		t.Fatalf("insert q4: %v", err)
	}

	// Link all 4 via SSOT paper_items (with score override on Q4)
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, created_at, updated_at) VALUES
		('pi1', 'p1', 'q1', 't1', 0, '1', 10, NULL, $1, $1),
		('pi2', 'p1', 'q2', 't1', 1, '2', 4,  NULL, $1, $1),
		('pi3', 'p1', 'q3', 't1', 2, '3', 5,  NULL, $1, $1),
		('pi4', 'p1', 'q4', 't1', 3, '4', 15, '{"p4_1": 5, "p4_2": 10}'::jsonb, $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert paper_items: %v", err)
	}

	// 1. Download tex_zip with showAnswers=true and compile via REAL /usr/bin/xelatex!
	rec := f.do(http.MethodGet, "/papers/p1/export?format=tex_zip&showAnswers=true", nil, cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /papers/p1/export?format=tex_zip failed: %d %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/zip") {
		t.Fatalf("unexpected Content-Type: %q", ct)
	}
	cd := rec.Header().Get("Content-Disposition")
	if !strings.Contains(cd, "filename*=UTF-8''") || !strings.Contains(cd, `filename="paper-latex.zip"`) {
		t.Fatalf("unexpected RFC 5987 Content-Disposition: %q", cd)
	}

	entries := readZipMap(t, rec.Body.Bytes())
	for name := range entries {
		if strings.HasSuffix(name, ".webp") {
			t.Fatalf("tex_zip must transcode WebP to PNG, found raw .webp entry: %s", name)
		}
	}

	mainTex, logText, pdfSize := extractAndCompileXeLaTeX(t, rec.Body.Bytes())
	t.Logf("Paper tex_zip compiled cleanly with xelatex: main.pdf=%d bytes, entries=%d", pdfSize, len(entries))

	if strings.Contains(logText, "Missing character") {
		t.Fatalf("xelatex log reported Missing character!\n%s", logText)
	}
	if strings.Contains(logText, "Dimension too large") {
		t.Fatalf("xelatex log reported Dimension too large!\n%s", logText)
	}
	if strings.Contains(mainTex, "STALE_FULL_LATEX_SHOULD_NOT_BE_USED") {
		t.Fatalf("export leaked stale papers.full_latex instead of SSOT paper_items")
	}
	if !strings.Contains(mainTex, `\clearpage`) || !strings.Contains(mainTex, `\section*{参考答案与解析}`) {
		t.Fatalf("expected unified end-of-document answer appendix after \\clearpage")
	}
	// Verify "0" answer in part 1 was NEVER swallowed!
	if !strings.Contains(mainTex, `\paragraph{第 4 题 (1)}`) || !strings.Contains(mainTex, `\textbf{参考答案：} 0`) {
		t.Fatalf("part 1 literal '0' answer was lost or malformed in main.tex:\n%s", mainTex)
	}
	// Verify SSOT part score override (5分 / 10分) was applied!
	if !strings.Contains(mainTex, "[5分]") || !strings.Contains(mainTex, "[10分]") {
		t.Fatalf("expected SSOT part_scores_override [5分]/[10分] in main.tex:\n%s", mainTex)
	}
	// Verify legacy duplicate part lines were stripped from parent stem!
	if strings.Count(mainTex, "求 $f(0)$ 的值；") != 1 {
		t.Fatalf("expected duplicate sub-question text stripped from parent stem, count=%d", strings.Count(mainTex, "求 $f(0)$ 的值；"))
	}

	// 2. Verify showAnswers=false strips all answers/analysis in tex_zip AND json
	recNoAns := f.do(http.MethodGet, "/papers/p1/export?format=tex_zip&showAnswers=false", nil, cookie)
	if recNoAns.Code != http.StatusOK {
		t.Fatalf("showAnswers=false tex_zip failed: %d %s", recNoAns.Code, recNoAns.Body.String())
	}
	noAnsEntries := readZipMap(t, recNoAns.Body.Bytes())
	noAnsTex := string(noAnsEntries["paper.tex"])
	if noAnsTex == "" {
		t.Fatalf("expected paper.tex in paper tex_zip, got entries=%v", mapKeys(noAnsEntries))
	}
	if strings.Contains(noAnsTex, "参考答案与解析") || strings.Contains(noAnsTex, "正弦定理") || strings.Contains(noAnsTex, "x = 42") {
		t.Fatalf("showAnswers=false leaked answers/analysis in main.tex:\n%s", noAnsTex)
	}

	recJSON := f.do(http.MethodGet, "/papers/p1/export?format=json&showAnswers=false", nil, cookie)
	if recJSON.Code != http.StatusOK {
		t.Fatalf("format=json showAnswers=false failed: %d %s", recJSON.Code, recJSON.Body.String())
	}
	if strings.Contains(recJSON.Body.String(), "正弦定理") || strings.Contains(recJSON.Body.String(), "x = 42") {
		t.Fatalf("format=json showAnswers=false leaked answers/analysis")
	}

	// 3. Seed a teacher mistake referencing q1 & q4, export POST /api/exports/worksheet (tex_zip),
	//    and compile with REAL /usr/bin/xelatex!
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, created_at, updated_at)
		VALUES
		('m1', 't1', 'q1', '几何错题', '', '误写成 $\angle A = 30^\circ$', '注意审题。', 'auto', $1, $1),
		('m2', 't1', 'q4', '函数错题', '', '把 $f(0)$ 算成 $1$', '零点代入需仔细。', 'auto', $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert mistakes: %v", err)
	}

	wsRec := f.do(http.MethodPost, "/exports/worksheet", map[string]any{
		"title":          "高一错题巩固专练",
		"format":         "tex_zip",
		"includeAnswers": true,
		"mistakeIds":     []string{"m1", "m2"},
	}, cookie)
	if wsRec.Code != http.StatusOK {
		t.Fatalf("POST /exports/worksheet failed: %d %s", wsRec.Code, wsRec.Body.String())
	}
	wsTex, wsLog, wsPdfSize := extractAndCompileXeLaTeX(t, wsRec.Body.Bytes())
	t.Logf("Worksheet tex_zip compiled cleanly with xelatex: main.pdf=%d bytes", wsPdfSize)
	if strings.Contains(wsLog, "Missing character") {
		t.Fatalf("worksheet xelatex log reported Missing character!\n%s", wsLog)
	}
	if !strings.Contains(wsTex, `\textbf{原错解：}`) || !strings.Contains(wsTex, `\textbf{参考答案：} 0`) {
		t.Fatalf("worksheet main.tex missing student wrong answer or '0' part answer:\n%s", wsTex)
	}
}
