package exports_test

import (
	"bytes"
	"context"
	"fmt"
	"image/color"
	"io"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func TestMarkdownZipAndPrintableHTMLXSSAndTeXInjectionHardening(t *testing.T) {
	f := newExportFixture(t)
	ctx := context.Background()
	now := time.Date(2026, 4, 20, 9, 0, 0, 0, time.UTC)

	f.seedUser("t_sec", "teacher_sec", "teacher", "Passw0rd!23")
	cookie := f.loginAs("teacher_sec", "Passw0rd!23")
	f.putAsset("papers/p_sec/fig.png", makePNGBytes(t, 64, 48, color.RGBA{40, 80, 160, 255}))

	hostileSVG := `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60" onload="alert(1)"><script>alert('xss')</script><foreignObject><body onload="alert(2)">bad</body></foreignObject><a href="javascript:alert(3)"><rect x="0" y="0" width="80" height="60" fill="url(https://evil.test/x)" stroke="#1D4ED8"/></a><circle cx="40" cy="30" r="12" fill="#2563EB" onclick="evil()"/></svg>`

	_, err := f.pg.Pool.Exec(ctx, `
		INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		VALUES ('p_sec', 't_sec', '<script>alert(1)</script> ^^5cinput{/etc/hostname} 试卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', '', 'library', $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert paper: %v", err)
	}
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, answer_latex, analysis_latex, figure_kind, figure_svg, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q_sec1', 't_sec', 'verified', 'written', 10,
			'题目含 <img src=x onerror=alert(1)> 与 ^^5cinput{/etc/passwd} 以及 \write18{id} 测试。',
			'答案 <b>0</b> \immediate\openout1=evil.txt',
			'解析 <script>evil()</script>',
			'geometry', $1, 'papers/p_sec/fig.png', 'svg', $2, $2)
	`, hostileSVG, now)
	if err != nil {
		t.Fatalf("insert q_sec1: %v", err)
	}
	_, err = f.pg.Pool.Exec(ctx, `
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq_sec1', 'p_sec', 'q_sec1', 't_sec', 0, '1', 10, $1, $1)
	`, now)
	if err != nil {
		t.Fatalf("insert pq_sec1: %v", err)
	}

	// 1. Printable HTML export: verify zero XSS and safe sanitized SVG + A4 print break
	htmlRec := f.do(http.MethodGet, "/papers/p_sec/export?format=html&showAnswers=true", nil, cookie)
	if htmlRec.Code != http.StatusOK {
		t.Fatalf("HTML export failed: %d %s", htmlRec.Code, htmlRec.Body.String())
	}
	if ct := htmlRec.Header().Get("Content-Type"); !strings.Contains(ct, "text/html") {
		t.Fatalf("expected text/html, got %q", ct)
	}
	if csp := htmlRec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox allow-modals") || !strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("expected sandboxed CSP on HTML export, got %q", csp)
	}
	htmlBody := htmlRec.Body.String()
	for _, forbidden := range []string{
		"<script>",
		"<img src=x",
		"onload=",
		`onclick="evil()`,
		"javascript:",
		"<foreignobject",
		"https://evil.test",
	} {
		if strings.Contains(strings.ToLower(htmlBody), forbidden) {
			t.Fatalf("Printable HTML leaked forbidden XSS fragment %q!", forbidden)
		}
	}
	if !strings.Contains(htmlBody, "&lt;script&gt;alert(1)&lt;/script&gt;") ||
		!strings.Contains(htmlBody, "&lt;img src=x onerror=alert(1)&gt;") {
		t.Fatalf("expected escaped HTML text in Printable HTML")
	}
	if !strings.Contains(htmlBody, `<circle cx="40" cy="30" r="12" fill="#2563EB"></circle>`) {
		t.Fatalf("expected passive SVG circle geometry preserved after sanitization")
	}
	if !strings.Contains(htmlBody, "break-before: page") {
		t.Fatalf("expected A4 print break-before: page rule in Printable HTML")
	}

	// 2. Markdown ZIP export: verify paper.md + sanitized figures/*.svg
	mdRec := f.do(http.MethodGet, "/papers/p_sec/export?format=md_zip&showAnswers=true", nil, cookie)
	if mdRec.Code != http.StatusOK {
		t.Fatalf("md_zip export failed: %d %s", mdRec.Code, mdRec.Body.String())
	}
	mdEntries := readZipMap(t, mdRec.Body.Bytes())
	mdDoc, ok := mdEntries["paper.md"]
	if !ok {
		t.Fatalf("expected paper.md in md_zip; entries=%v", mapKeys(mdEntries))
	}
	if !strings.Contains(string(mdDoc), "figures/") {
		t.Fatalf("expected paper.md to reference figures/ asset")
	}
	mdLower := strings.ToLower(string(mdDoc))
	if strings.Contains(mdLower, "<script>") || strings.Contains(mdLower, "<img src=x") {
		t.Fatalf("paper.md leaked raw HTML XSS tags:\n%s", string(mdDoc))
	}
	for name, content := range mdEntries {
		if strings.HasSuffix(name, ".svg") {
			s := strings.ToLower(string(content))
			if strings.Contains(s, "<script") || strings.Contains(s, "onload") || strings.Contains(s, "foreignobject") {
				t.Fatalf("SVG entry %s was not sanitized: %s", name, string(content))
			}
		}
	}

	// 3. TeX injection blocking + REAL xelatex compilation on hostile input!
	// A TeX export now needs a vector renderer even if a legacy raster key exists.
	renderer := stubTranscoder{canSVG: true, svgFn: func(_ context.Context, svg string) ([]byte, error) {
		if !strings.Contains(svg, "<circle") || strings.Contains(svg, "<script") {
			t.Fatal("expected sanitized vector input")
		}
		return makePNGBytes(t, 80, 60, color.RGBA{50, 60, 70, 255}), nil
	}}
	router := mountTestExportsRouter(t, f.pg, exports.Deps{Store: f.assetStore, Transcoder: renderer, Auth: staticAuth{actor: exports.Actor{ID: "t_sec", Role: "teacher"}}, SpoolDir: t.TempDir()})
	texRec := doReqWithCtx(ctx, router, http.MethodGet, "/papers/p_sec/export?format=tex_zip&showAnswers=true", nil)
	if texRec.Code != http.StatusOK {
		t.Fatalf("tex_zip hostile export failed: %d %s", texRec.Code, texRec.Body.String())
	}
	mainTex, logText, pdfSize := extractAndCompileXeLaTeX(t, texRec.Body.Bytes())
	t.Logf("Hostile-input tex_zip safely compiled with xelatex: main.pdf=%d bytes", pdfSize)
	if strings.Contains(mainTex, "^^") {
		t.Fatalf("main.tex leaked raw ^^ TeX hex escape:\n%s", mainTex)
	}
	if strings.Contains(mainTex, `\write18`) || strings.Contains(mainTex, `\immediate`) || strings.Contains(mainTex, `\openout`) {
		t.Fatalf("main.tex leaked dangerous TeX command:\n%s", mainTex)
	}
	if strings.Contains(logText, "/etc/passwd") || strings.Contains(logText, "(/etc/hostname)") {
		t.Fatalf("xelatex attempted to read host file!\n%s", logText)
	}
}

func TestSanitizeSVGBlocksDTDAndExternalURLs(t *testing.T) {
	dtd := `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>`
	if got := exports.SanitizeSVG(dtd); got != "" {
		t.Fatalf("expected DTD SVG to be rejected, got %q", got)
	}
	nonSVG := `<html><body>hello</body></html>`
	if got := exports.SanitizeSVG(nonSVG); got != "" {
		t.Fatalf("expected non-SVG root to be rejected, got %q", got)
	}
}

func TestStreamingZipO1HeapMemoryBound(t *testing.T) {
	dir := t.TempDir()
	fs, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	// Create 40 distinct ~256 KiB PNG-headered files (~10 MiB total)
	const (
		numFiles = 40
		fileSize = 256 * 1024
	)
	pngHead := makePNGBytes(t, 16, 16, color.RGBA{10, 20, 30, 255})
	payload := make([]byte, fileSize)
	copy(payload, pngHead)
	for i := len(pngHead); i < len(payload); i++ {
		payload[i] = byte((i * 31) & 0xff)
	}

	ctx := context.Background()
	questions := make([]exports.ExportQuestion, numFiles)
	for i := 0; i < numFiles; i++ {
		key := fmt.Sprintf("bulk/fig_%03d.png", i)
		payload[len(payload)-1] = byte(i)
		if err := fs.Put(ctx, key, payload); err != nil {
			t.Fatalf("Put %s: %v", key, err)
		}
		questions[i] = exports.ExportQuestion{
			Key:            fmt.Sprintf("q%d", i),
			No:             fmt.Sprintf("%d", i+1),
			Kind:           "written",
			StemLatex:      fmt.Sprintf("第 %d 题配图测试", i+1),
			FigureImageKey: key,
			FigureMode:     "image",
		}
	}

	assetStore := exports.WrapStorage(fs, dir)
	doc := &exports.ExportDocument{Title: "大卷流式内存压测", Questions: questions}
	plan := exports.NewAssetPlan()
	if err := plan.PlanDocumentAssets(ctx, assetStore, nil, doc, true); err != nil {
		t.Fatalf("PlanDocumentAssets: %v", err)
	}
	if len(plan.Assets) != numFiles {
		t.Fatalf("expected %d planned assets, got %d", numFiles, len(plan.Assets))
	}

	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)

	var outBytes int64
	cw := &discardCounter{n: &outBytes}
	err = exports.StreamDocumentZip(
		ctx, cw, "main.tex", doc, true,
		exports.RenderOptions{ShowAnswers: false, IncludeGraphicx: true, Plan: plan},
		assetStore, nil, time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("StreamDocumentZip: %v", err)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)

	var delta int64
	if after.HeapAlloc > before.HeapAlloc {
		delta = int64(after.HeapAlloc - before.HeapAlloc)
	}
	t.Logf("Streamed %d x 256KiB ZIP (%d bytes output), post-GC HeapAlloc delta=%d bytes", numFiles, outBytes, delta)
	if outBytes < int64(numFiles*fileSize) {
		t.Fatalf("expected streamed ZIP >= %d bytes, got %d", numFiles*fileSize, outBytes)
	}
	if delta > 2*1024*1024 {
		t.Fatalf("expected O(1) heap delta < 2 MiB, got %d bytes", delta)
	}

	// Sanity check a small buffer produces a valid readable ZIP
	var smallBuf bytes.Buffer
	smallDoc := &exports.ExportDocument{Title: "小卷校验", Questions: questions[:2]}
	smallPlan := exports.NewAssetPlan()
	_ = smallPlan.PlanDocumentAssets(ctx, assetStore, nil, smallDoc, true)
	if err := exports.StreamDocumentZip(ctx, &smallBuf, "main.tex", smallDoc, true,
		exports.RenderOptions{Plan: smallPlan}, assetStore, nil, time.Now().UTC()); err != nil {
		t.Fatalf("small StreamDocumentZip: %v", err)
	}
	entries := readZipMap(t, smallBuf.Bytes())
	if len(entries) != 3 { // main.tex + 2 PNGs
		t.Fatalf("expected 3 zip entries, got %d", len(entries))
	}
}

type discardCounter struct{ n *int64 }

func (d *discardCounter) Write(p []byte) (int, error) {
	*d.n += int64(len(p))
	return io.Discard.Write(p)
}
