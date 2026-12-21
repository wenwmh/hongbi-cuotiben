package exports_test

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
)

func TestLaTeXAndTikZAdversarialSanitizationAndRealXeLaTeXGate(t *testing.T) {
	// 1. TikZ strict closure + allowlist checks
	if got := exports.SanitizeTikZBlock(m0aSampleTikZ); got == "" {
		t.Fatalf("valid M0-A TikZ was falsely rejected")
	}
	badTikZCases := []string{
		`\begin{tikzpicture}\draw (0,0)--(1,1);\write18{id}\end{tikzpicture}`,
		`\begin{tikzpicture}\node{\UseName{input}{/etc/passwd}};\end{tikzpicture}`,
		`\begin{tikzpicture}\node{\ExplSyntaxOn \file_input:n{/etc/passwd}};\end{tikzpicture}`,
		`\begin{tikzpicture}\draw (0,0)--(1,1);`,
		`\begin{tikzpicture}\draw (0,0)--(1,1);\end{tikzpicture}\end{center}\input{/etc/passwd}`,
		`\begin{tikzpicture}[foo/.code={\input{/etc/passwd}}]\draw (0,0)--(1,1);\end{tikzpicture}`,
		`\begin{tikzpicture}\pgfdeclareimage{x}{/etc/passwd}\end{tikzpicture}`,
	}
	for _, tc := range badTikZCases {
		if got := exports.SanitizeTikZBlock(tc); got != "" {
			t.Fatalf("hostile/unclosed TikZ was NOT rejected: input=%q got=%q", tc, got)
		}
	}

	// 2. Real XeLaTeX compilation of all R1 P0-3 & R2 P0-4 / P1-2 / P2-3 payloads
	partTikZ := `\begin{tikzpicture}\draw (0,0) -- (2,0) -- (1,1.5) -- cycle;\end{tikzpicture}`
	optTikZ := `\begin{tikzpicture}\draw (0,0) circle (0.6);\end{tikzpicture}`
	doc := &exports.ExportDocument{
		Title: "LaTeX 对抗清洗与真机编译验证",
		Questions: []exports.ExportQuestion{
			{
				Key: "q1", No: "1", Kind: "written",
				StemLatex:    `某商品涨价 25% 后售价为 120 元，求原价。已知 $a = 20%$，填空：已知 $x = 1$，则 $y =$ ____。下列关于 A & B 的说法：第一行\n第二行，带圈数字 $①$ 与中文 $面积=5$，孤立美元 $50。`,
				AnswerLatex:  `\UseName{input}{/etc/passwd} \ExpandArgs{c}{input}{/etc/passwd} \ExplSyntaxOn \file_input:n{/etc/passwd} \ExplSyntaxOff \InputIfFileExists{/etc/passwd}{}{} \pgfdeclareimage{a}{/etc/passwd} \lccode65=66 \lowercase{A} \end{document} \@ifnextchar 正确答案为 $25%$。`,
				Rubric:       []exports.RubricItem{{ID: "r1", Step: `列式 $x=2$ 且 $\Delta > 0$`, Points: 5}},
				OptionLayout: "inline-4",
				StructuredOptions: []exports.StructuredOption{
					{Key: "A", FigureTikZ: &optTikZ},
					{Key: "B", FigureTikZ: &optTikZ},
					{Key: "C", FigureTikZ: &optTikZ},
					{Key: "D", FigureTikZ: &optTikZ},
				},
				Parts: []exports.QuestionPart{
					{ID: "p1", PartNo: "1", Kind: "written", StemLatex: "子问 TikZ 测试", FigureTikZ: &partTikZ, AnswerLatex: "0"},
				},
			},
		},
	}

	var texBuf bytes.Buffer
	if err := exports.EmitLaTeX(&texBuf, doc, exports.RenderOptions{ShowAnswers: true, IncludeAnalysis: true}); err != nil {
		t.Fatalf("EmitLaTeX: %v", err)
	}
	texStr := texBuf.String()
	for _, forbidden := range []string{`\UseName`, `\ExpandArgs`, `\ExplSyntaxOn`, `\file_input`, `\InputIfFileExists`, `\pgfdeclareimage`, `\lccode`, `\lowercase`, `\@ifnextchar`} {
		if strings.Contains(texStr, forbidden) {
			t.Fatalf("SanitizeLaTeXContent leaked forbidden command %q:\n%s", forbidden, texStr)
		}
	}
	if strings.Count(texStr, `\end{document}`) != 1 {
		t.Fatalf("expected exactly one \\end{document}, got %d", strings.Count(texStr, `\end{document}`))
	}
	if !strings.Contains(texStr, `25\%`) || !strings.Contains(texStr, `A \& B`) || !strings.Contains(texStr, `\text{①}`) {
		t.Fatalf("expected escaped percent/ampersand and wrapped circled numeral:\n%s", texStr)
	}
	if !strings.Contains(texStr, `列式 $x=2$`) {
		t.Fatalf("expected rubric math formulas preserved (not EscapeTeXText):\n%s", texStr)
	}
	if !strings.Contains(texStr, `\draw (0,0) -- (2,0) -- (1,1.5) -- cycle;`) {
		t.Fatalf("expected standalone format=tex to render part.FigureTikZ")
	}
	if !strings.Contains(texStr, `\resizebox{\linewidth}{!}`) {
		t.Fatalf("expected 4-col option FigureTikZ wrapped with \\resizebox")
	}

	var zipBuf bytes.Buffer
	if err := exports.StreamDocumentZip(context.Background(), &zipBuf, "paper.tex", doc, true,
		exports.RenderOptions{ShowAnswers: true, IncludeAnalysis: true}, nil, nil, time.Now().UTC()); err != nil {
		t.Fatalf("StreamDocumentZip: %v", err)
	}
	_, logText, pdfSize := extractAndCompileXeLaTeX(t, zipBuf.Bytes())
	if pdfSize == 0 || strings.Contains(logText, "Missing character") {
		t.Fatalf("adversarial xelatex compile failed or had Missing character:\n%s", logText)
	}
}

func TestMarkdownDedupeHeaderAndCaddyCanaryContracts(t *testing.T) {
	// 1. Markdown sanitization & alt breakout protection + no duplicate answer box
	mdDoc := &exports.ExportDocument{
		Title: "标题 <script>x()</script>",
		Questions: []exports.ExportQuestion{{
			Key: "q1", No: "1](https://evil.test/track.png)", Kind: "written",
			StemLatex: `比较 $x < y$ 且 <img src=x onerror=1> 与 <iframe src="https://evil.test"></iframe>`,
			StudentRecord: &exports.StudentWrongRecord{
				Page: 1, Verdict: "wrong", MaxScore: 10,
				StudentAnswerLatex: `<svg onload=alert(1)> 错解 $a < b$`,
			},
		}},
	}
	var mdBuf bytes.Buffer
	_ = exports.EmitMarkdown(&mdBuf, mdDoc, exports.RenderOptions{IncludeAnswerSpace: true})
	mdStr := mdBuf.String()
	if strings.Contains(mdStr, "<script>") || strings.Contains(mdStr, "<img src=x") || strings.Contains(mdStr, "<iframe") || strings.Contains(mdStr, "<svg onload") {
		t.Fatalf("EmitMarkdown leaked raw HTML:\n%s", mdStr)
	}
	if !strings.Contains(mdStr, "$x < y$") || !strings.Contains(mdStr, "$a < b$") {
		t.Fatalf("EmitMarkdown mangled valid math comparison:\n%s", mdStr)
	}
	if strings.Contains(mdStr, "> （作答区）") {
		t.Fatalf("batch student review MD should skip duplicate > （作答区）")
	}
	if alt := exports.EscapeMarkdownAlt("第1题](https://evil.test/x.png)![a"); strings.ContainsAny(alt, "[]()!") {
		t.Fatalf("EscapeMarkdownAlt did not neutralize breakout chars: %q", alt)
	}

	// 2. RFC 5987 Content-Disposition semicolon encoding & control char stripping
	cd := exports.ContentDispositionAttachment("八年级;数学\t期中\x1b卷.tex", "paper.tex")
	if !strings.Contains(cd, "%3B") {
		t.Fatalf("expected semicolon encoded as %%3B in Content-Disposition: %q", cd)
	}
	if _, rhs, ok := strings.Cut(cd, "filename*=UTF-8''"); !ok || strings.Contains(rhs, ";") || strings.ContainsAny(rhs, "\t\x1b\r\n") {
		t.Fatalf("unsafe filename* in Content-Disposition: %q", cd)
	}

	// 3. Single-line inline part stripping & negative lookbehind protecting f(1)=0
	parts := []exports.QuestionPart{
		{ID: "p1", PartNo: "1", StemLatex: "求最小值；", AnswerLatex: "$f(2)=0$"},
		{ID: "p2", PartNo: "2", StemLatex: "求单调区间", AnswerLatex: "$(0,+\\infty)$"},
	}
	stripped := exports.StripDuplicatePartsFromStem("已知 $f(x)=x^2$。(1) 求最小值；(2) 求单调区间", parts)
	if stripped != "已知 $f(x)=x^2$。" {
		t.Fatalf("expected single-line inline parts stripped, got %q", stripped)
	}
	entries := exports.CollectAnswerEntries([]exports.ExportQuestion{{
		Key: "q_f1", No: "1", AnswerLatex: "$f(1)=0$", Parts: parts,
		StudentRecord: &exports.StudentWrongRecord{StudentAnswerLatex: "错解"},
	}}, exports.RenderOptions{ShowAnswers: true, IncludeStudentWrong: true})
	if len(entries) < 3 || entries[0].AnswerLatex != "$f(1)=0$" {
		t.Fatalf("reSolMarker falsely corrupted $f(1)=0$ parent answer: %+v", entries)
	}

	// 4. Composite HTML omits contradictory empty parent answer placeholder
	var htmlBuf bytes.Buffer
	compDoc := &exports.ExportDocument{
		Title: "复合题",
		Questions: []exports.ExportQuestion{{
			Key: "qc", No: "1", StemLatex: "已知函数", AnswerLatex: "(1) 0",
			StudentRecord: &exports.StudentWrongRecord{StudentAnswerLatex: "原错解"},
			Parts:         []exports.QuestionPart{{ID: "p1", PartNo: "1", StemLatex: "求值", AnswerLatex: "0"}},
		}},
	}
	_ = exports.EmitHTML(context.Background(), &htmlBuf, compDoc, exports.HTMLRenderOptions{
		RenderOptions: exports.RenderOptions{ShowAnswers: true, IncludeStudentWrong: true},
	})
	if strings.Contains(htmlBuf.String(), "暂无标准答案") {
		t.Fatalf("composite HTML emitted contradictory empty-answer placeholder")
	}

	// 5. Caddyfile.m1-canary upstream ports, header hygiene, and exact method + single-segment regex verification
	rawCaddy, err := os.ReadFile(filepath.Join("..", "..", "deploy", "Caddyfile.m1-canary"))
	if err != nil {
		t.Fatalf("read Caddyfile.m1-canary: %v", err)
	}
	caddyText := string(rawCaddy)
	for _, want := range []string{"hongbi-core:8083", "api:8082", "web:8080"} {
		if !strings.Contains(caddyText, want) {
			t.Fatalf("Caddyfile.m1-canary missing expected upstream %q", want)
		}
	}
	for _, bad := range []string{"hongbi-core:8080", "api-ts:3000", "web:80\n", "header_up X-Forwarded-Proto", "header_up X-Forwarded-For"} {
		if strings.Contains(caddyText, bad) {
			t.Fatalf("Caddyfile.m1-canary contains forbidden legacy config %q", bad)
		}
	}
	matchCaddyGo := parseCaddyGoMatchers(t, caddyText)
	mustRouteToGo := [][2]string{
		{"GET", "/api/health"}, {"PATCH", "/api/admin/users/u1"},
		{"GET", "/api/providers"}, {"PATCH", "/api/providers/p1"}, {"DELETE", "/api/prompt-templates/pt1"},
		{"GET", "/api/papers/p1/pages/1"}, {"HEAD", "/api/papers/p1/questions/q1/figure"},
		{"GET", "/api/papers/p1/questions/q1/options/A/figure"}, {"GET", "/api/questions/q1/options/A/figure"},
		{"GET", "/api/student/assignments/a1/results/r1/figure"}, {"GET", "/api/papers/p1/export-preflight"},
		{"GET", "/api/papers/p1/export"}, {"POST", "/api/exports/worksheet"},
		{"GET", "/api/batches/b1/export-mistakes.zip"}, {"GET", "/api/student/mistakes/export"}, {"POST", "/api/student/mistakes/export"},
	}
	for _, tc := range mustRouteToGo {
		if !matchCaddyGo(tc[0], tc[1]) {
			t.Fatalf("Caddyfile.m1-canary failed to route %s %s to Go", tc[0], tc[1])
		}
	}
	mustStayOnTS := [][2]string{
		{"DELETE", "/api/papers/p1/questions/q1/figure"}, {"DELETE", "/api/papers/p1/questions/q1/options/A/figure"},
		{"POST", "/api/papers/p1/questions/q1/redraw-figure"}, {"POST", "/api/questions/q1/redraw-figure"},
		{"POST", "/api/providers/discover-models"}, {"POST", "/api/providers/capabilities"}, {"POST", "/api/providers/p1/test"},
		{"POST", "/api/prompt-templates/preview"}, {"POST", "/api/prompt-templates/pt1/clone"},
		{"GET", "/api/batches/b1/export/csv"}, {"GET", "/api/batches/b1/export/zip"},
		{"GET", "/api/student/assignments"}, {"GET", "/api/student/assignments/a1"},
		{"POST", "/api/student/assignments/a1/submit"}, {"GET", "/api/student/assignments/a1/export.pdf"},
		{"GET", "/api/submissions/s1/export.pdf"}, {"POST", "/api/papers/p1/export"},
	}
	for _, tc := range mustStayOnTS {
		if matchCaddyGo(tc[0], tc[1]) {
			t.Fatalf("Caddyfile.m1-canary WRONGLY hijacked unmigrated TS route %s %s!", tc[0], tc[1])
		}
	}
}

func parseCaddyGoMatchers(t *testing.T, caddyText string) func(method, path string) bool {
	t.Helper()
	type rule struct {
		methods map[string]bool
		paths   map[string]bool
		re      *regexp.Regexp
	}
	var rules []rule
	lines := strings.Split(caddyText, "\n")
	for i := 0; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "@") || !strings.HasSuffix(line, "{") {
			continue
		}
		r := rule{methods: map[string]bool{}, paths: map[string]bool{}}
		for i++; i < len(lines); i++ {
			cur := strings.TrimSpace(lines[i])
			if cur == "}" {
				break
			}
			fields := strings.Fields(cur)
			if len(fields) < 2 {
				continue
			}
			switch fields[0] {
			case "method":
				for _, m := range fields[1:] {
					r.methods[m] = true
				}
			case "path":
				for _, p := range fields[1:] {
					r.paths[p] = true
				}
			case "path_regexp":
				r.re = regexp.MustCompile(fields[1])
			}
		}
		rules = append(rules, r)
	}
	if len(rules) == 0 {
		t.Fatalf("no named matchers parsed from Caddyfile.m1-canary")
	}
	return func(method, path string) bool {
		for _, r := range rules {
			if len(r.methods) > 0 && !r.methods[method] {
				continue
			}
			if r.re != nil && r.re.MatchString(path) {
				return true
			}
			if r.paths[path] {
				return true
			}
		}
		return false
	}
}
