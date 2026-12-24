package pool

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestComputeQuestionFingerprintAndNormalization(t *testing.T) {
	// Unicode superscripts/subscripts must NOT collide after NFKC.
	fpSup := ComputeQuestionFingerprint("written", "求 x² + 1 的值", nil, nil, nil)
	fpSub := ComputeQuestionFingerprint("written", "求 x₂ + 1 的值", nil, nil, nil)
	fpNum := ComputeQuestionFingerprint("written", "求 x2 + 1 的值", nil, nil, nil)
	if fpSup == fpSub || fpSup == fpNum || fpSub == fpNum {
		t.Fatalf("expected distinct fingerprints: sup=%s sub=%s num=%s", fpSup, fpSub, fpNum)
	}
	if !strings.HasPrefix(fpSup, "sha256:") || len(fpSup) != 7+64 {
		t.Fatalf("unexpected fingerprint format: %s", fpSup)
	}

	// Stage direction stripped from stem produces same fingerprint.
	fpClean := ComputeQuestionFingerprint("choice", "下列图形中是轴对称图形的是", nil, nil, nil)
	fpWithDir := ComputeQuestionFingerprint("choice", "下列图形中是轴对称图形的是（图中给出 A、B、C、D 四个图形）", nil, nil, nil)
	if fpClean != fpWithDir {
		t.Fatalf("expected stage direction to be stripped identically: %s vs %s", fpClean, fpWithDir)
	}

	// Numeric condition in parens must be preserved.
	fpCond := ComputeQuestionFingerprint("choice", "下列图形中是轴对称图形的是（其中半径为3）", nil, nil, nil)
	if fpClean == fpCond {
		t.Fatal("expected math condition in parens to remain in fingerprint")
	}
}

func TestNormalizeChoiceOptionsEdgeCases(t *testing.T) {
	// Bare shells with figure collapse to in_stem_figure.
	res := normalizeChoiceOptions(choiceNormInput{
		Kind:        "choice",
		StemLatex:   "选出正确图形（如图给出了四个图形）",
		OptionsJSON: []string{"A", "B", "C", "D"},
		HasFigure:   true,
	})
	if res.OptionLayout != "in_stem_figure" || len(res.OptionsJSON) != 0 || len(res.StructuredOptions) != 4 {
		t.Fatalf("unexpected shell normalization: %+v", res)
	}
	if strings.Contains(res.StemLatex, "如图") {
		t.Fatalf("expected stage direction stripped: %s", res.StemLatex)
	}

	// Non-choice clears options.
	w := normalizeChoiceOptions(choiceNormInput{
		Kind:        "written",
		StemLatex:   "证明题",
		OptionsJSON: []string{"A. 1", "B. 2"},
	})
	if len(w.OptionsJSON) != 0 || len(w.StructuredOptions) != 0 || w.OptionLayout != "auto" {
		t.Fatalf("expected non-choice options cleared: %+v", w)
	}
}

func TestSanitizeSVGAndCleanPreview(t *testing.T) {
	dirty := `<svg viewBox="0 0 10 10" onclick="alert(1)"><script>evil()</script><circle cx="5" cy="5" r="4" fill="red"/><a href="javascript:alert(1)">x</a></svg>`
	clean := SanitizeSVG(&dirty)
	if clean == nil {
		t.Fatal("expected valid sanitized svg")
	}
	if strings.Contains(*clean, "script") || strings.Contains(*clean, "onclick") || strings.Contains(*clean, "javascript") {
		t.Fatalf("unsafe svg leaked: %s", *clean)
	}
	if !strings.Contains(*clean, `<circle cx="5" cy="5" r="4" fill="red">`) {
		t.Fatalf("expected passive circle kept: %s", *clean)
	}

	preview := CleanQuestionPreviewText(`如图 $\odot O$ 半径为 $\frac32$，$\left. \triangle ABC \right.$`, 36)
	if strings.Contains(preview, `\odot`) || strings.Contains(preview, `\frac`) || strings.Contains(preview, `$`) {
		t.Fatalf("raw LaTeX leaked in preview: %s", preview)
	}
	if !strings.Contains(preview, "⊙O") || !strings.Contains(preview, "3/2") || !strings.Contains(preview, "△ABC") {
		t.Fatalf("unexpected preview formatting: %s", preview)
	}
}

func TestLocalTextEmbedding1536UnitNormAndSimilarity(t *testing.T) {
	a := LocalTextEmbedding1536("已知二次函数 $y = x^2 - 4x + 3$，求顶点坐标")
	b := LocalTextEmbedding1536("求二次函数 y = x^2 - 4x + 3 的顶点坐标")
	c := LocalTextEmbedding1536("化学实验室制取氧气的方法与化学方程式")
	if len(a) != EmbeddingDim {
		t.Fatalf("expected dim %d, got %d", EmbeddingDim, len(a))
	}
	var normSq, simAB, simAC float64
	for i := 0; i < EmbeddingDim; i++ {
		normSq += a[i] * a[i]
		simAB += a[i] * b[i]
		simAC += a[i] * c[i]
	}
	if math.Abs(normSq-1.0) > 1e-6 {
		t.Fatalf("expected unit vector, normSq=%f", normSq)
	}
	if simAB <= simAC+0.2 {
		t.Fatalf("expected higher cosine similarity for related math query: ab=%f ac=%f", simAB, simAC)
	}
}

func TestReconcileSlotAfterErrataPreservesCustomOverride(t *testing.T) {
	// Default slot (matched previous default 10) tracks new sum 12.
	updatedParts := []QuestionPart{
		{ID: "p1", PartNo: "(1)", MaxScore: 5},
		{ID: "p2", PartNo: "(2)", MaxScore: 7},
	}
	maxS, ov, ch := ReconcileSlotAfterErrata(updatedParts, 12, 10, 10, nil)
	if maxS != 12 || ov != nil || !ch {
		t.Fatalf("expected default slot updated to 12: max=%v ov=%v ch=%v", maxS, ov, ch)
	}

	// Custom slot override (slot max=15 with p1=5, p2=10) is preserved!
	customOv := map[string]float64{"p1": 5, "p2": 10}
	maxS2, ov2, ch2 := ReconcileSlotAfterErrata(updatedParts, 12, 10, 15, customOv)
	if maxS2 != 15 || ov2["p1"] != 5 || ov2["p2"] != 10 || ch2 {
		t.Fatalf("expected custom slot override preserved: max=%v ov=%v ch=%v", maxS2, ov2, ch2)
	}

	// Custom slot max=15 when part IDs changed rescales parts to sum to 15.
	renamedParts := []QuestionPart{
		{ID: "p1", PartNo: "(1)", MaxScore: 5},
		{ID: "p3", PartNo: "(2)", MaxScore: 10},
	}
	maxS3, ov3, ch3 := ReconcileSlotAfterErrata(renamedParts, 15, 10, 15, customOv)
	if maxS3 != 15 || ov3 != nil || !ch3 {
		t.Fatalf("expected rescaled/aligned override cleared when matching new default: max=%v ov=%v ch=%v", maxS3, ov3, ch3)
	}
}

func TestCrossStackNodeGoldenHashesNoHTMLEscape(t *testing.T) {
	// Exact Node JSON.stringify SHA-256 golden hashes with <, >, &, and <svg>.
	const wantFP = "sha256:fce4d865891360a5b0a5a30c43733b8b7c4f8e74617fbea16a900937a91a710d"
	const wantQV = "0e033ce3a78ef66f61599be205432e660ed7bbded8c24e8c43e019891e4a3565"

	gotFP := ComputeQuestionFingerprint(
		"written",
		`已知 $x < 3$ 且 $a > b$，满足 \begin{cases} x + y &= 1 \end{cases}`,
		[]StructuredOption{{Key: "A", ContentLatex: `x < 3 & a > b`}},
		nil, nil,
	)
	if gotFP != wantFP {
		t.Fatalf("ComputeQuestionFingerprint HTML-escape parity mismatch:\ngot:  %s\nwant: %s", gotFP, wantFP)
	}

	svg := `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"></circle></svg>`
	gotQV := questionVersion(PoolQuestionView{
		ID:                 "q-golden-1",
		OwnerID:            "u-teacher-1",
		PoolStatus:         "verified",
		Subject:            "数学",
		Kind:               "written",
		DefaultMaxScore:    5,
		StemLatex:          `已知 $x < 3$ 且 $a > b$，\begin{cases} x + y &= 1 \end{cases}`,
		OptionsJson:        []string{},
		StructuredOptions:  []StructuredOption{},
		OptionLayout:       "auto",
		Parts:              []QuestionPart{},
		AnswerLatex:        `$x < 3 & a > b$`,
		AnalysisLatex:      `由 $a > b$ 且 $x < 3$ 得结论`,
		AnswerSource:       "teacher",
		FigureKind:         "geometry",
		DiagramSpec:        json.RawMessage("null"),
		FigureSvg:          &svg,
		FigureMode:         "svg",
		KnowledgePoints:    []string{"不等式"},
		Rubric:             []RubricItem{},
		ContentFingerprint: wantFP,
		CreatedAt:          "2026-01-01T00:00:00.000Z",
	})
	if gotQV != wantQV {
		t.Fatalf("questionVersion HTML-escape parity mismatch:\ngot:  %s\nwant: %s", gotQV, wantQV)
	}
}

func TestGeminiEmbeddingPathEscapeAlwaysApplied(t *testing.T) {
	for _, modelName := range []string{
		"models/../../v1/admin/action?debug=1#frag",
		"MODELS/../../v1/admin/action?debug=1",
		"text-embedding-004/../../evil?x=1",
	} {
		var gotEscapedPath, gotRawQuery string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotEscapedPath = r.URL.EscapedPath()
			gotRawQuery = r.URL.RawQuery
			vals := make([]float64, 32)
			vals[0] = 1
			_ = json.NewEncoder(w).Encode(map[string]any{
				"embedding": map[string]any{"values": vals},
			})
		}))
		cfg := &externalEmbedConfig{
			BaseURL:        srv.URL + "/v1beta",
			EmbeddingModel: modelName,
			APIKey:         "test-key",
		}
		_, err := callGeminiEmbedding(context.Background(), srv.Client(), cfg, "hello")
		srv.Close()
		if err != nil {
			t.Fatalf("callGeminiEmbedding(%q) err=%v", modelName, err)
		}
		if gotRawQuery != "" {
			t.Fatalf("query injection leaked for %q: rawQuery=%q", modelName, gotRawQuery)
		}
		if !strings.Contains(gotEscapedPath, "/v1beta/models/") || strings.Contains(gotEscapedPath, "/admin/") {
			t.Fatalf("path traversal not escaped for %q: escapedPath=%q", modelName, gotEscapedPath)
		}
	}
}

func TestLockOrderRetryMaps55P03To409AndSearchLatexAndStrictValidation(t *testing.T) {
	// R1 P1-1: exhausted 55P03 maps to 409 Conflict.
	_, err := withLockOrderRetry(context.Background(), func() (int, error) {
		return 0, &pgconn.PgError{Code: "55P03"}
	})
	se, ok := IsStatusError(err)
	if !ok || se.Status != http.StatusConflict || se.Message != "资源锁定超时，请稍后重试" {
		t.Fatalf("expected 409 lock timeout error, got %v", err)
	}

	// R2 P2-2: CleanQuestionPreviewText preserves trig/log/lim function names.
	prev := CleanQuestionPreviewText(`计算 $\sin x + \cos 30^\circ + \tan\alpha + \cot\theta + \log_2 x + \ln x + \lg 10 + \lim_{x\to 0}$`, 120)
	for _, fn := range []string{"sin", "cos", "tan", "cot", "log", "ln", "lg", "lim"} {
		if !strings.Contains(prev, fn) {
			t.Fatalf("expected function name %q preserved in preview: %q", fn, prev)
		}
	}

	// R2 P2-3: NormalizeLatexForSearch replaces \times2 and \div3 without affecting \timesx.
	norm := NormalizeLatexForSearch(`$3\times2 + 6\div3 + \left(x\right) + \timesx$`, nil)
	if norm != `3*2 + 6/3 + (x) + \timesx` {
		t.Fatalf("unexpected NormalizeLatexForSearch output: %q", norm)
	}

	// R2 P2-3: parseStrictJSONObject rejects wrong-case keys and explicit null on non-nullable optional fields.
	if _, err := parseAndValidateStructuredOptions(json.RawMessage(`[{"KEY":"A","contentLatex":"1"}]`)); err == nil {
		t.Fatal("expected wrong-case KEY rejected")
	}
	if _, err := parseAndValidateStructuredOptions(json.RawMessage(`[{"key":"A","contentLatex":null}]`)); err == nil {
		t.Fatal("expected explicit null contentLatex rejected")
	}
	if _, err := parseAndValidateRubric(json.RawMessage(`[{"id":"r1","step":"step1","points":2,"rule":null}]`)); err == nil {
		t.Fatal("expected explicit null rule rejected")
	}
	if _, err := parseAndValidateParts(json.RawMessage(`[{"id":"p1","partNo":"(1)","maxScore":5,"stemLatex":"x","kind":null}]`)); err == nil {
		t.Fatal("expected explicit null part kind rejected")
	}

	// R2 P0-2: parsePartsJSON backfills missing Kind to "written".
	parsed := parsePartsJSON([]byte(`[{"id":"p1","partNo":"(1)","maxScore":5,"stemLatex":"x"}]`))
	if len(parsed) != 1 || parsed[0].Kind != "written" || parsed[0].OptionLayout != "auto" {
		t.Fatalf("expected missing part kind defaulted to written: %+v", parsed)
	}
}
