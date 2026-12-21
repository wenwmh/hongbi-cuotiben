package pool

import (
	"math"
	"strings"
	"testing"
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
