package grader

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_DraftStandardPreservedWhenManualAfterFailedAnchor(t *testing.T) {
	subID := "sub-failed-anchor-1"
	manualAfterFail := DraftStandard{
		Status:             "ready",
		SourceSubmissionID: &subID,
		GeneratedAt:        nil,
		UpdatedAt:          "2027-01-01T12:00:00.000Z",
		Questions: []DraftStandardQuestion{
			{No: "1", Kind: "fill", MaxScore: 5, StemLatex: "手录题1", AnswerLatex: "42"},
		},
	}
	if isUneditedAutoAnchoredDraft(&manualAfterFail) {
		t.Fatal("manual draft saved after failed anchor (GeneratedAt == nil) MUST NOT be treated as unedited auto-anchor")
	}
	emptyGen := "   "
	manualEmptyGen := manualAfterFail
	manualEmptyGen.GeneratedAt = &emptyGen
	if isUneditedAutoAnchoredDraft(&manualEmptyGen) {
		t.Fatal("manual draft with blank GeneratedAt MUST NOT be treated as unedited auto-anchor")
	}
	b := sqlcgen.Batch{SolveBeforeGrade: false, DraftStandard: mustMarshalNoEscape(manualAfterFail)}
	if got := activeDraftStandardForBatch(b); got == nil || len(got.Questions) != 1 || got.Questions[0].AnswerLatex != "42" {
		t.Fatalf("SolveBeforeGrade=false must preserve teacher manual draft after failed anchor, got %+v", got)
	}

	// Equivalent RFC3339 instants in different timezone/precision must compare equal as unedited auto-anchor.
	genUTC := "2027-01-01T10:00:00Z"
	uneditedAuto := DraftStandard{
		Status:             "ready",
		SourceSubmissionID: &subID,
		GeneratedAt:        &genUTC,
		UpdatedAt:          "2027-01-01T18:00:00.000+08:00",
		Questions:          manualAfterFail.Questions,
	}
	if !isUneditedAutoAnchoredDraft(&uneditedAuto) {
		t.Fatal("RFC3339 equivalent timestamps must be recognized as unedited auto-anchored draft")
	}
	bAuto := sqlcgen.Batch{SolveBeforeGrade: false, DraftStandard: mustMarshalNoEscape(uneditedAuto)}
	if got := activeDraftStandardForBatch(bAuto); got != nil {
		t.Fatalf("SolveBeforeGrade=false must suppress unedited auto-anchored draft, got %+v", got)
	}

	editedAuto := uneditedAuto
	editedAuto.UpdatedAt = "2027-01-01T18:05:00+08:00"
	if isUneditedAutoAnchoredDraft(&editedAuto) {
		t.Fatal("teacher-edited auto-anchored draft must NOT be treated as unedited")
	}

	nonTime := "legacy-v1"
	legacySame := DraftStandard{SourceSubmissionID: &subID, GeneratedAt: &nonTime, UpdatedAt: " legacy-v1 "}
	if !isUneditedAutoAnchoredDraft(&legacySame) {
		t.Fatal("unparseable timestamp fallback must compare trimmed strings")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_CompositeExpandInheritsAntiWashFields(t *testing.T) {
	flatStds := []StandardItem{
		{PaperItemID: "pi-18-1", No: "18(1)", Kind: "written", MaxScore: 4},
		{PaperItemID: "pi-18-2", No: "18(2)", Kind: "written", MaxScore: 6},
	}
	parentRow := GradedQuestion{
		QuestionNo: "18", Page: 1, Pages: []int{1, 2},
		Verdict: "partial", Score: floatPtr(7), MaxScore: 10,
		Status: "needs_review", PrimaryStatus: "needs_review",
		HardGateReason:    "matched_conclusion_penalized",
		QuestionToTeacher: "请核对另解步骤",
		Alternatives: []ReadingOption{
			{Label: "全对", Reading: "x=5", Outcome: "correct", EarnedScore: floatPtr(4), Rationale: "另解成立"},
		},
		HasIncompletePages: true, PageOverflowed: true, DroppedPages: []int{9},
		SameWindowDuplicateCount: 2,
		Comment:                  "母题评语\n" + CrossWindowReviewNote,
		PartResults: []GradedPartResult{
			{PartNo: "(1)", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, StudentAnswerLatex: "x=5", Comment: "小问1正确"},
			{PartNo: "(2)", Verdict: "partial", Score: floatPtr(3), MaxScore: 6, StudentAnswerLatex: "y=2", Comment: ""},
		},
	}
	aligned := AlignCompositeAndFlatGrades(map[string]GradedQuestion{"18": parentRow}, flatStds)
	c1, ok1 := aligned["slot:pi-18-1"]
	c2, ok2 := aligned["slot:pi-18-2"]
	if !ok1 || !ok2 {
		t.Fatalf("expected expanded flat children, got %+v", aligned)
	}
	for _, c := range []GradedQuestion{c1, c2} {
		if c.Status != "needs_review" || c.PrimaryStatus != "needs_review" ||
			c.HardGateReason != "matched_conclusion_penalized" || c.QuestionToTeacher != "请核对另解步骤" ||
			len(c.Alternatives) != 1 || !c.HasIncompletePages || !c.PageOverflowed ||
			len(c.DroppedPages) != 1 || c.DroppedPages[0] != 9 || c.SameWindowDuplicateCount != 2 ||
			!strings.Contains(c.Comment, CrossWindowReviewNote) {
			t.Fatalf("expanded child lost anti-wash fields: %+v", c)
		}
	}
	if !strings.Contains(c1.Comment, "小问1正确") {
		t.Fatalf("expected child 1 comment preserved alongside CrossWindowReviewNote, got %q", c1.Comment)
	}

	// Fallback HardGateReason = "expanded_part_needs_review" when parent has Status=needs_review, PrimaryStatus=ok, HardGateReason="".
	fallbackParent := GradedQuestion{
		QuestionNo: "18", Page: 1, Pages: []int{1},
		Verdict: "correct", Score: floatPtr(10), MaxScore: 10,
		Status: "needs_review", PrimaryStatus: "ok", HardGateReason: "",
		PartResults: []GradedPartResult{
			{PartNo: "(1)", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, StudentAnswerLatex: "x=5"},
		},
	}
	alignedFB := AlignCompositeAndFlatGrades(map[string]GradedQuestion{"18": fallbackParent}, flatStds)
	fbChild := alignedFB["slot:pi-18-1"]
	if fbChild.Status != "needs_review" || fbChild.HardGateReason != "expanded_part_needs_review" {
		t.Fatalf("expected expanded_part_needs_review fallback, got status=%q hardGate=%q", fbChild.Status, fbChild.HardGateReason)
	}
	rcAgree := &QuestionRecheck{
		Status: "agreed", Agreed: true, Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
		Evidence: ReviewEvidence{Reading: "x=5"},
	}
	audit := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&fbChild, rcAgree, &audit, &flatStds[0])
	if fbChild.Status != "needs_review" {
		t.Fatal("expanded child with expanded_part_needs_review must NOT be washed to ok")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_ReviewEvidencePersistsAndRestoresGatesAndPrimaryReview(t *testing.T) {
	// 1. reconcileOnPages sets HardGateReason = same_window_duplicate even in free grading.
	rows, _ := reconcileOnPages(map[string]GradedQuestion{
		"1": {
			QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
			Status: "ok", PrimaryStatus: "ok", StudentAnswerLatex: "x=9", SameWindowDuplicateCount: 1,
		},
	}, nil, false, map[int]bool{1: true})
	if len(rows) != 1 || rows[0].Status != "needs_review" || rows[0].HardGateReason != "same_window_duplicate" {
		t.Fatalf("expected same_window_duplicate hard gate, got %+v", rows)
	}

	// 2. BuildPrimaryReviewEvidence and applyRecheck persist HardGateReason & PrimaryNeedsReview.
	evDup := BuildPrimaryReviewEvidence(rows[0], nil)
	if evDup == nil || evDup.HardGateReason != "same_window_duplicate" || evDup.PrimaryNeedsReview {
		t.Fatalf("unexpected BuildPrimaryReviewEvidence for duplicate gate: %+v", evDup)
	}
	primOnly := GradedQuestion{
		QuestionNo: "2", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
		Status: "needs_review", PrimaryStatus: "needs_review", StudentAnswerLatex: "x=2",
	}
	failAudit := RecheckAuditRecord{Status: RecheckAuditFailed, Reason: "timeout"}
	applyRecheck(&primOnly, nil, &failAudit, nil)
	if failAudit.Evidence == nil || !failAudit.Evidence.PrimaryNeedsReview {
		t.Fatalf("failed recheck must persist PrimaryNeedsReview on audit.Evidence, got %+v", failAudit.Evidence)
	}

	// 3. Round-trip JSON through applyStoredReviewEvidence -> agreeing blind recheck must NOT wash!
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"hardGateReason", string(mustMarshalNoEscape(evDup))},
		{"primaryNeedsReview", string(mustMarshalNoEscape(failAudit.Evidence))},
		{"legacyHasIssues", `{"primary":"x=2","reading":"x=2","hasIssues":true}`},
		{"legacyReason", `{"primary":"x=2","reading":"x=2","reason":"reading_diff"}`},
	} {
		restored := GradedQuestion{
			QuestionNo: "2", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
			Status: "needs_review", StudentAnswerLatex: "x=2",
		}
		applyStoredReviewEvidence(&restored, []byte(tc.raw))
		rcAgree := &QuestionRecheck{
			Status: "agreed", Agreed: true, Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
			Evidence: ReviewEvidence{Reading: "x=2"},
		}
		aud := RecheckAuditRecord{Status: RecheckAuditAgreed}
		applyRecheck(&restored, rcAgree, &aud, nil)
		if restored.Status != "needs_review" {
			t.Fatalf("%s: agreeing retry washed status to ok: %+v", tc.name, restored)
		}
	}

	// 4. Legacy row with no review_evidence but same-window duplicate note in comment stays protected.
	legacyRow := sqlcgen.QuestionResult{
		QuestionNo: "3", Page: 1, Pages: []byte(`[1]`), Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
		Status: "regrading", StudentAnswerLatex: "x=3",
		Comment: "正式试卷同窗题号「3」重复输出 2 次，已归并并转人工复核\n独立复核调用失败，请教师人工核对原卷。",
	}
	restoredLegacy, err := restorePrimary(legacyRow)
	if err != nil {
		t.Fatal(err)
	}
	if restoredLegacy.HardGateReason != "same_window_duplicate" || restoredLegacy.SameWindowDuplicateCount < 1 {
		t.Fatalf("restorePrimary failed to recover legacy duplicate gate: %+v", restoredLegacy)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_RegionGuardrailsSlotKeyIsolationAndMultiModuleOverlap(t *testing.T) {
	// Two modules both have QuestionNo="1" on Page 1 with overlapping boxes -> MUST NOT skip overlap!
	rows := []RegionAuditRow{
		{SlotKey: "slot:uuid-m1-q1", QuestionNo: "1", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 100, 800, 300}}}},
		{SlotKey: "slot:uuid-m1-q2", QuestionNo: "2", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 350, 800, 480}}}},
		{SlotKey: "slot:uuid-m2-q1", QuestionNo: "1", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 120, 800, 320}}}},
		{SlotKey: "slot:uuid-m2-q2", QuestionNo: "2", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 600, 800, 750}}}},
	}
	audit := AuditSubmissionAnswerRegionRows(rows)
	w1 := FormatPositionWarning(audit["slot:uuid-m1-q1"])
	w2 := FormatPositionWarning(audit["slot:uuid-m2-q1"])
	if w1 == "" || w2 == "" {
		t.Fatalf("multi-module same-page overlapping Q1 must flag both slots: m1=%q m2=%q", w1, w2)
	}
	if strings.Contains(w1, "uuid-") || strings.Contains(w2, "uuid-") || !strings.Contains(w1, "第 1 题") {
		t.Fatalf("warnings must use human-readable QuestionNo and never leak SlotKey/UUID: m1=%q m2=%q", w1, w2)
	}
	if len(audit["slot:uuid-m1-q2"]) != 0 || len(audit["slot:uuid-m2-q2"]) != 0 {
		t.Fatalf("non-overlapping M1-Q2 / M2-Q2 must not receive false inversion/overlap warnings: %+v", audit)
	}

	// Same-module parent/child still exempted; ApplyAnswerRegionGuardrails isolates warnings by PaperItemID.
	graded := []GradedQuestion{
		{PaperItemID: "pi-15", QuestionNo: "15", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 100, 800, 300}}}},
		{PaperItemID: "pi-15-1", QuestionNo: "15(1)", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 120, 800, 280}}}},
	}
	out := ApplyAnswerRegionGuardrails(graded)
	if out[0].PositionWarning != "" || out[1].PositionWarning != "" {
		t.Fatalf("same-module parent/child must remain exempt from overlap: %+v", out)
	}
}
