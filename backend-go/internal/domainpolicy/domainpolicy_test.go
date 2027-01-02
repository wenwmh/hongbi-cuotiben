package domainpolicy_test

import (
	"crypto/md5" // #nosec G501 -- verifies PostgreSQL md5(figure_svg) parity
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPlaceholderStemAndCompositeParts(t *testing.T) {
	placeholders := []struct {
		name      string
		stem      string
		displayNo string
	}{
		{"empty", "", ""},
		{"whitespace", "   \n\t ", "1"},
		{"word_fullwidth", "（Word 试卷内容）", ""},
		{"word_ascii", "(Word 试卷内容)", ""},
		{"free_direct_stub", "第 3 题（自由直批占位，待补充原题干）", "3"},
		{"answer_sheet_stub", "第 2 题（纯答题卡占位，待关联正式试卷）", "2"},
		{"proofread_desk_stub", "第 5 题（可在试卷校对台补全原题干）", "5"},
		{"pending_original_stub", "此处待补充原题干", ""},
		{"stem_pending_stub", "题干待补全", ""},
		{"short_pending_stub", "待补全", ""},
		{"bare_chinese_no", "第 12 题", ""},
		{"bare_sub_no_regex", "第18(1)题", ""},
		{"equals_display_no", "(1)", "(1)"},
		{"equals_circled_display_no", "①", "(1)"},
	}
	for _, tc := range placeholders {
		if !domainpolicy.IsPlaceholderStem(tc.stem, tc.displayNo) {
			t.Fatalf("%s: expected IsPlaceholderStem(%q, %q) == true", tc.name, tc.stem, tc.displayNo)
		}
	}

	validStems := []struct {
		stem      string
		displayNo string
	}{
		{"已知函数 $f(x) = x^2 - 2x + 1$，求最小值。", "1"},
		{"第 1 题图所示，求 $\\angle ABC$ 的度数", "1"},
		{"解方程 $2x + 3 = 7$", "2"},
	}
	for _, tc := range validStems {
		if domainpolicy.IsPlaceholderStem(tc.stem, tc.displayNo) {
			t.Fatalf("expected valid stem %q (no=%q) not to be placeholder", tc.stem, tc.displayNo)
		}
	}

	if !domainpolicy.HasPlaceholderStem("已知集合 $A$", "1", []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"(1)"}]`)) {
		t.Fatal("expected part stem equal to partNo to be detected as placeholder")
	}
	if !domainpolicy.HasPlaceholderStem("已知集合 $A$", "1", []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"待补全"}]`)) {
		t.Fatal("expected part stem carrying 待补全 to be detected as placeholder")
	}
	if !domainpolicy.HasPlaceholderStem("已知集合 $A$", "1", []byte(`[{"id":"p1","partNo":"(1)","stemLatex":""}]`)) {
		t.Fatal("expected empty part stemLatex to be detected as placeholder")
	}
	if domainpolicy.HasPlaceholderStem("已知函数 $f(x)=x^2$", "1", []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"求单调区间"}]`)) {
		t.Fatal("expected complete composite question not to be flagged as placeholder")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestUnresolvedAnalysisWarnings(t *testing.T) {
	if got := domainpolicy.FindUnresolvedAnalysisWarning("推导\n[多窗口答案冲突待核]", nil); got != "冲突待核" {
		t.Fatalf("want 冲突待核, got %q", got)
	}
	if got := domainpolicy.FindUnresolvedAnalysisWarning("结论[几何定锚未经数值沙箱验证]", nil); got != "未经数值沙箱验证" {
		t.Fatalf("want 未经数值沙箱验证, got %q", got)
	}
	if got := domainpolicy.FindUnresolvedAnalysisWarning("结论[未经沙箱验证]", nil); got != "未经沙箱验证" {
		t.Fatalf("want 未经沙箱验证, got %q", got)
	}

	partAna := []byte(`[{"id":"p1","partNo":"(1)","analysisLatex":"步骤[未经数值沙箱验证]","answerLatex":"60"}]`)
	if !domainpolicy.HasUnresolvedWarning("顶层干净", partAna) {
		t.Fatal("expected warning in parts[*].analysisLatex to be detected")
	}

	partAns := []byte(`[{"id":"p1","partNo":"(1)","analysisLatex":"干净","answerLatex":"3（冲突待核）"}]`)
	if got := domainpolicy.FindUnresolvedAnalysisWarning("顶层干净", partAns); got != "冲突待核" {
		t.Fatalf("expected warning in parts[*].answerLatex to return 冲突待核, got %q", got)
	}

	cleanParts := []byte(`[{"id":"p1","partNo":"(1)","analysisLatex":"移项得 x=2","answerLatex":"2"}]`)
	if domainpolicy.HasUnresolvedWarning("标准解析", cleanParts) {
		t.Fatal("expected clean top-level and part fields to have no warning")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPendingVectorReview(t *testing.T) {
	const svg = `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>`
	sum := md5.Sum([]byte(svg)) // #nosec G401 -- verifies PostgreSQL md5(figure_svg) parity
	hashLower := hex.EncodeToString(sum[:])
	hashUpper := "  " + strings.ToUpper(hashLower) + " "
	wrongHash := "00000000000000000000000000000000"

	if domainpolicy.PendingVectorReview("geometry", "   ", nil) {
		t.Fatal("empty figureSvg must not require vector review")
	}
	if !domainpolicy.PendingVectorReview("geometry", svg, nil) {
		t.Fatal("nil reviewedSvgHash with non-empty SVG must be pending vector review")
	}
	if !domainpolicy.PendingVectorReview("geometry", svg, &wrongHash) {
		t.Fatal("mismatched reviewedSvgHash must be pending vector review")
	}
	if domainpolicy.PendingVectorReview("geometry", svg, &hashLower) {
		t.Fatal("matching lowercase MD5 must not be pending vector review")
	}
	if domainpolicy.PendingVectorReview("geometry", svg, &hashUpper) {
		t.Fatal("matching uppercase/padded MD5 must not be pending vector review")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestIsUnverifiedAIQuestionMatrix(t *testing.T) {
	cases := []struct {
		name string
		in   domainpolicy.QuestionTrustInput
		want bool
	}{
		{
			name: "verified_teacher_clean",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "teacher", AnalysisLatex: "标准解析"},
			want: false,
		},
		{
			name: "verified_official_clean",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "official", MathWitnessStatus: "verified"},
			want: false,
		},
		{
			name: "verified_none_no_truth",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "none"},
			want: false,
		},
		{
			name: "candidate_official_clean",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "candidate", AnswerSource: "official", AnalysisLatex: "官方答案"},
			want: false,
		},
		{
			name: "ai_generated_always_untrusted",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "ai_generated", AnalysisLatex: "AI解析"},
			want: true,
		},
		{
			name: "ai_unverified_ghost_always_untrusted",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "candidate", AnswerSource: "ai_unverified"},
			want: true,
		},
		{
			name: "candidate_none_untrusted",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "candidate", AnswerSource: "none"},
			want: true,
		},
		{
			name: "structured_conflict_flag",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "official", HasAnswerConflict: true},
			want: true,
		},
		{
			name: "structured_witness_unverified",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "teacher", MathWitnessStatus: "unverified"},
			want: true,
		},
		{
			name: "structured_witness_falsified",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "teacher", MathWitnessStatus: "falsified"},
			want: true,
		},
		{
			name: "structured_placeholder_stem",
			in:   domainpolicy.QuestionTrustInput{PoolStatus: "verified", AnswerSource: "teacher", IsPlaceholderStem: true},
			want: true,
		},
		{
			name: "part_text_warning_fallback",
			in: domainpolicy.QuestionTrustInput{
				PoolStatus:   "verified",
				AnswerSource: "official",
				PartsJSON:    []byte(`[{"partNo":"(1)","analysisLatex":"[未经沙箱验证]"}]`),
			},
			want: true,
		},
	}

	for _, tc := range cases {
		if got := domainpolicy.IsUnverifiedAIQuestion(tc.in); got != tc.want {
			t.Fatalf("%s: IsUnverifiedAIQuestion(%+v) = %v, want %v", tc.name, tc.in, got, tc.want)
		}
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestIsSettledResult(t *testing.T) {
	sc := 4.0
	nan := math.NaN()

	if !domainpolicy.IsSettledResult("ok", "wrong", "1", &sc, nil) {
		t.Fatal("expected clean wrong result with nil reviewHold to be settled")
	}
	if !domainpolicy.IsSettledResult("ok", "correct", "18(1)", &sc, []byte("null")) {
		t.Fatal("expected null reviewHold JSON to be settled")
	}
	if !domainpolicy.IsSettledResult("ok", "partial", "第2题", &sc, []byte(" { } ")) {
		t.Fatal("expected empty JSON object {} reviewHold to be settled")
	}

	if domainpolicy.IsSettledResult("needs_review", "wrong", "1", &sc, nil) {
		t.Fatal("needs_review status must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "review", "1", &sc, nil) {
		t.Fatal("review verdict must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "wrong", "1", nil, nil) {
		t.Fatal("nil score must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "wrong", "1", &nan, nil) {
		t.Fatal("NaN score must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "wrong", "未识别题号", &sc, nil) {
		t.Fatal("placeholder questionNo must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "wrong", "1", &sc, []byte("low_confidence")) {
		t.Fatal("text reviewHold must not be settled")
	}
	if domainpolicy.IsSettledResult("ok", "wrong", "1", &sc, []byte(`{"reason":"recheck_conflict"}`)) {
		t.Fatal("non-empty JSON object reviewHold must not be settled")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestComputeQuestionReadinessCapabilities(t *testing.T) {
	// 1. Clean verified teacher question -> all capabilities true, blockers marshals as []
	ready := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:   "verified",
		AnswerSource: "teacher",
		StemLatex:    "求函数 $f(x)=x^2-4x+3$ 的零点",
		FigureKind:   "none",
	})
	if !ready.CanConfirmAnswer || !ready.CanVerify || !ready.CanAssemble || len(ready.Blockers) != 0 {
		t.Fatalf("expected all capabilities true and 0 blockers, got %+v", ready)
	}
	rawJSON, err := json.Marshal(ready)
	if err != nil || !strings.Contains(string(rawJSON), `"blockers":[]`) {
		t.Fatalf("expected non-null empty JSON array blockers, got %s (err=%v)", string(rawJSON), err)
	}

	// 2. Clean candidate AI question -> CanConfirmAnswer & CanVerify true, CanAssemble false
	candAI := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:   "candidate",
		AnswerSource: "ai_generated",
		StemLatex:    "已知 $a+b=3$，求 $a^2+b^2$ 的最小值",
		FigureKind:   "none",
	})
	if !candAI.CanConfirmAnswer || !candAI.CanVerify || candAI.CanAssemble {
		t.Fatalf("clean candidate AI readiness mismatch: %+v", candAI)
	}

	// 3. Conflicted question -> all false, blocker includes answer_conflict
	conf := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:        "candidate",
		AnswerSource:      "teacher",
		StemLatex:         "解方程 $3x=9$",
		HasAnswerConflict: true,
	})
	if conf.CanConfirmAnswer || conf.CanVerify || conf.CanAssemble {
		t.Fatalf("conflicted question must block all capabilities: %+v", conf)
	}

	// 4. Geometry question missing vector SVG -> CanConfirmAnswer true, CanVerify & CanAssemble false
	missingVec := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:   "candidate",
		AnswerSource: "official",
		StemLatex:    "如图，在 $\\triangle ABC$ 中，求证 $AB=AC$",
		FigureKind:   "geometry",
		FigureSvg:    "",
	})
	if !missingVec.CanConfirmAnswer || missingVec.CanVerify || missingVec.CanAssemble {
		t.Fatalf("missing geometry SVG readiness mismatch: %+v", missingVec)
	}

	// 5. Placeholder stem -> blocks all three
	ph := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:   "incomplete",
		AnswerSource: "none",
		StemLatex:    "第 4 题（自由直批占位）",
	})
	if ph.CanConfirmAnswer || ph.CanVerify || ph.CanAssemble {
		t.Fatalf("placeholder stem must block all capabilities: %+v", ph)
	}
}
