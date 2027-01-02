package grader

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2_SlotIDProtocolAndAlgebraFalsificationGate(t *testing.T) {
	// 1. StandardItem.PaperItemID serializes as "slotId", DraftStandardQuestion exposes slotId/answerSource/teacherConfirmed.
	stdJSON := string(mustMarshalNoEscape(StandardItem{PaperItemID: "pi-slot-1", No: "1", MaxScore: 5}))
	if !strings.Contains(stdJSON, `"slotId":"pi-slot-1"`) {
		t.Fatalf("StandardItem must serialize PaperItemID as slotId: %s", stdJSON)
	}
	dqJSON := string(mustMarshalNoEscape(DraftStandardQuestion{
		SlotID: "slot_1_1", No: "1", Kind: "fill", MaxScore: 4, AnswerSource: "teacher", TeacherConfirmed: true,
	}))
	if !strings.Contains(dqJSON, `"slotId":"slot_1_1"`) || !strings.Contains(dqJSON, `"answerSource":"teacher"`) || !strings.Contains(dqJSON, `"teacherConfirmed":true`) {
		t.Fatalf("DraftStandardQuestion missing slot/trust JSON fields: %s", dqJSON)
	}

	// 2. Prompt & schema expose slot_id always and detected_student_name ONLY on page-1 windows.
	pWithName := ComposeGradingPrompt(GradingPromptInput{
		Standards:                   []StandardItem{{PaperItemID: "pi-m1-1", No: "1", MaxScore: 3}},
		IncludeFirstPageStudentName: true,
	})
	if !strings.Contains(pWithName, "slot_id") || !strings.Contains(pWithName, "detected_student_name") {
		t.Fatalf("page-1 prompt missing slot_id or detected_student_name directive")
	}
	pNoName := ComposeGradingPrompt(GradingPromptInput{
		Standards:                   []StandardItem{{PaperItemID: "pi-m1-1", No: "1", MaxScore: 3}},
		IncludeFirstPageStudentName: false,
	})
	if strings.Contains(pNoName, "detected_student_name") {
		t.Fatalf("non-page-1 prompt must not request detected_student_name")
	}
	propsPage1 := gradesOutputSchemaForWindow(true)["properties"].(map[string]any)
	propsOther := gradesOutputSchemaForWindow(false)["properties"].(map[string]any)
	if _, ok := propsPage1["detected_student_name"]; !ok {
		t.Fatal("page-1 output schema missing detected_student_name")
	}
	if _, ok := propsOther["detected_student_name"]; ok {
		t.Fatal("non-page-1 output schema must not include detected_student_name")
	}

	// 3. Exact slot_id binds duplicate-numbered standards out of order AND isolates algebra falsifications per slot_id!
	stds := []StandardItem{
		{PaperItemID: "slot-m1-1", No: "1", Kind: "fill", MaxScore: 3, AnswerLatex: "5"},
		{PaperItemID: "slot-m2-1", No: "1", Kind: "fill", MaxScore: 6, AnswerLatex: "7"},
	}
	witness := agent.NewMathWitnessSession()
	// verify_math falsifies "5" ONLY on slot-m2-1 (NOT slot-m1-1!).
	witness.RecordAlgebraEquivalence("slot-m2-1", "1", "5", "7", false, "5 != 7")

	// slot-m1-1 with student_answer="5" MUST pass validation (physically isolated from slot-m2-1!).
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{
			{"slot_id": "slot-m1-1", "question_no": "1", "page": 1, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "5"},
		},
	}, 1, stds, witness); err != nil {
		t.Fatalf("slot-m2-1 algebra falsification bled into slot-m1-1: %v", err)
	}
	// slot-m2-1 with student_answer="5" and verdict="correct", needs_review=false MUST be hard-blocked!
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{
			{"slot_id": "slot-m2-1", "question_no": "1", "page": 1, "verdict": "correct", "score": 6.0, "max_score": 6.0, "student_answer_latex": "5"},
		},
	}, 1, stds, witness); err == nil {
		t.Fatal("expected verify_math algebra falsification on slot-m2-1 to hard-block verdict=correct")
	}
	// verify_step_chain failure on slot-m1-1 blocks student_steps containing failed step.
	witness.RecordStepChainResult("slot-m1-1", "1", false, "2x=9")
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{
			{
				"slot_id": "slot-m1-1", "question_no": "1", "page": 1, "verdict": "correct",
				"score": 3.0, "max_score": 3.0, "student_answer_latex": "5",
				"student_steps": []string{"2x=9", "x=5"},
			},
		},
	}, 1, stds, witness); err == nil {
		t.Fatal("expected verify_step_chain failure to block verdict=correct")
	}
	// Recheck validation ALSO hard-blocks algebra falsification by slot_id.
	if _, err := validateRecheckOutput(map[string]any{
		"slot_id": "slot-m2-1", "reading": "5", "verdict": "correct", "score": 6.0, "max_score": 6.0,
		"issues": []string{}, "comment": "ok", "step_scores": []any{}, "part_results": []any{},
		"intentSummary": "", "questionToTeacher": "",
	}, "1", 6.0, nil, &stds[1], witness); err == nil {
		t.Fatal("expected validateRecheckOutput to hard-block slot-scoped verify_math falsification")
	}

	// Out-of-order GradeWindows submission with slot_id binds each row directly to its immutable PaperItemID.
	var detected string
	merged, err := GradeWindows(context.Background(), GradingInput{
		Pages:     []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Questions: stds,
		OnDetectedStudentName: func(name string) {
			detected = name
		},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			v, verr := req.Validate(map[string]any{
				"detected_student_name": "姓名：林清河",
				"results": []map[string]any{
					{"slot_id": "slot-m2-1", "question_no": "1", "page": 1, "verdict": "correct", "score": 6.0, "max_score": 6.0, "student_answer_latex": "7"},
					{"slot_id": "slot-m1-1", "question_no": "1", "page": 1, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "5"},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil {
		t.Fatalf("GradeWindows slot_id failed: %v", err)
	}
	if detected != "姓名：林清河" {
		t.Fatalf("expected detected_student_name callback, got %q", detected)
	}
	rows, anoms := ReconcileGradesWithAudit(merged, stds, true)
	if len(anoms) != 0 || len(rows) != 2 {
		t.Fatalf("unexpected reconcile result: rows=%+v anoms=%+v", rows, anoms)
	}
	if rows[0].PaperItemID != "slot-m1-1" || *rows[0].Score != 3 || rows[1].PaperItemID != "slot-m2-1" || *rows[1].Score != 6 {
		t.Fatalf("slot_id out-of-order binding mismatch: %+v", rows)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2_DuplicateNoUniqueCompositeFoldAndCircledParts(t *testing.T) {
	// 1. Paper has "一、填空 1" (no Parts) + "二、解答 1(1)(2)" (unique composite with Parts):
	//    flat "1(1)" and "1(2)" MUST fold cleanly into the unique composite parent!
	stds := []StandardItem{
		{PaperItemID: "slot-fill-1", No: "1", Kind: "fill", MaxScore: 4, Page: 1},
		{
			PaperItemID: "slot-comp-1", No: "1", Kind: "written", MaxScore: 10, Page: 2,
			Parts: []StandardPartItem{
				{ID: "p1", PartNo: "(1)", MaxScore: 4},
				{ID: "p2", PartNo: "(2)", MaxScore: 6},
			},
		},
	}
	merged := map[string]GradedQuestion{
		"slot:slot-fill-1": {PaperItemID: "slot-fill-1", QuestionNo: "1", Page: 1, Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Status: "ok"},
		"1(1)":             {QuestionNo: "1(1)", Page: 2, Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Status: "ok", StudentAnswerLatex: "x=1"},
		"1(2)":             {QuestionNo: "1(2)", Page: 2, Verdict: "partial", Score: floatPtr(4), MaxScore: 6, Status: "ok", StudentAnswerLatex: "y=2"},
	}
	rows, anoms := ReconcileGradesWithAudit(merged, stds, true)
	if len(anoms) != 0 || len(rows) != 2 {
		t.Fatalf("unique composite under duplicate No='1' failed to fold: rows=%+v anoms=%+v", rows, anoms)
	}
	if rows[1].PaperItemID != "slot-comp-1" || rows[1].Status != "ok" || rows[1].Score == nil || *rows[1].Score != 8 || len(rows[1].PartResults) != 2 {
		t.Fatalf("expected folded composite score 8/10 with 2 parts, got %+v", rows[1])
	}

	// 2. Two composite "1" parents on DIFFERENT pages disambiguate flat children by page!
	twoCompStds := []StandardItem{
		{
			PaperItemID: "slot-c1-p1", No: "1", Kind: "written", MaxScore: 6, Page: 1,
			Parts: []StandardPartItem{{ID: "a1", PartNo: "(1)", MaxScore: 3}, {ID: "a2", PartNo: "(2)", MaxScore: 3}},
		},
		{
			PaperItemID: "slot-c1-p2", No: "1", Kind: "written", MaxScore: 10, Page: 2,
			Parts: []StandardPartItem{{ID: "b1", PartNo: "(1)", MaxScore: 4}, {ID: "b2", PartNo: "(2)", MaxScore: 6}},
		},
	}
	pageMerged := map[string]GradedQuestion{
		"1(1)": {QuestionNo: "1(1)", Page: 2, Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Status: "ok"},
		"1(2)": {QuestionNo: "1(2)", Page: 2, Verdict: "correct", Score: floatPtr(6), MaxScore: 6, Status: "ok"},
	}
	pRows, pAnoms := ReconcileGradesWithAudit(pageMerged, twoCompStds, true)
	if len(pAnoms) != 0 || pRows[1].Status != "ok" || pRows[1].Score == nil || *pRows[1].Score != 10 {
		t.Fatalf("page-disambiguated composite fold failed: rows=%+v anoms=%+v", pRows, pAnoms)
	}

	// 3. Circled ①② vs (1)(2) under the same composite parent MUST NOT collide in NormalizeParts!
	circledStd := &StandardItem{
		PaperItemID: "slot-18", No: "18", Kind: "written", MaxScore: 12,
		Parts: []StandardPartItem{
			{ID: "p-paren1", PartNo: "(1)", MaxScore: 4, AnswerLatex: "2"},
			{ID: "p-circ1", PartNo: "①", MaxScore: 4, AnswerLatex: "3"},
			{ID: "p-tri", PartNo: "(1)①", MaxScore: 4, AnswerLatex: "5"},
		},
	}
	checked := CheckStandard(GradedQuestion{
		PaperItemID: "slot-18", QuestionNo: "18", Page: 1, Verdict: "correct", Score: floatPtr(12), MaxScore: 12, Status: "ok",
		PartResults: []GradedPartResult{
			{PartNo: "(1)", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, StudentAnswerLatex: "2"},
			{PartNo: "①", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, StudentAnswerLatex: "3"},
			{PartNo: "(1)①", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, StudentAnswerLatex: "5"},
		},
	}, circledStd)
	if checked.Status != "ok" || checked.HardGateReason != "" || len(checked.PartResults) != 3 {
		t.Fatalf("circled ① vs (1) parts falsely failed CheckStandard: %+v", checked)
	}
	if checked.PartResults[0].PartID != "p-paren1" || checked.PartResults[1].PartID != "p-circ1" || checked.PartResults[2].PartID != "p-tri" {
		t.Fatalf("circled vs paren PartIDs mismatched: %+v", checked.PartResults)
	}
	// Genuine duplicate "(1)" and "（1）" must still be rejected.
	if _, err := NormalizeParts(nil, []StandardPartItem{{ID: "x1", PartNo: "(1)"}, {ID: "x2", PartNo: "（1）"}}); err == nil {
		t.Fatal("genuine duplicate (1) vs （1） must still be rejected")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2_CleanDetectedStudentName(t *testing.T) {
	cases := []struct {
		raw        string
		batchTitle string
		paperTitle string
		want       string
	}{
		{raw: "姓名：王小明", batchTitle: "八年级数学出门考", paperTitle: "第一单元卷", want: "王小明"},
		{raw: "  姓 名 : 李 华  ", batchTitle: "周测", paperTitle: "", want: "李华"},
		{raw: "学生姓名：阿依古丽·买买提", batchTitle: "期中测试", paperTitle: "", want: "阿依古丽·买买提"},
		{raw: "Name: Alice Wang", batchTitle: "English Quiz", paperTitle: "", want: "Alice Wang"},
		{raw: "张三", batchTitle: "张三的补考卷", paperTitle: "", want: "张三"},
		{raw: "出门考", batchTitle: "出门考", paperTitle: "", want: ""},
		{raw: "八年级数学", batchTitle: "八年级数学周测", paperTitle: "", want: ""},
		{raw: "物理作业", batchTitle: "练习", paperTitle: "", want: ""},
		{raw: "初三(2)班", batchTitle: "", paperTitle: "", want: ""},
		{raw: "测试试卷", batchTitle: "", paperTitle: "", want: ""},
		{raw: "S01", batchTitle: "", paperTitle: "", want: ""},
		{raw: "王", batchTitle: "", paperTitle: "", want: ""},
		{raw: "未填写", batchTitle: "", paperTitle: "", want: ""},
		{raw: "春季提高班拔高", batchTitle: "春季提高班拔高", paperTitle: "", want: ""},
	}
	for _, tc := range cases {
		if got := cleanDetectedStudentName(tc.raw, tc.batchTitle, tc.paperTitle); got != tc.want {
			t.Errorf("cleanDetectedStudentName(%q, %q, %q) = %q, want %q", tc.raw, tc.batchTitle, tc.paperTitle, got, tc.want)
		}
	}
}

func makeMarkerCornerJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := color.RGBA{R: 20, G: 20, B: 220, A: 255} // blue background
			if x < w/2 && y < h/2 {
				c = color.RGBA{R: 230, G: 20, B: 20, A: 255} // top-left red
			}
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 98}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2_AutoSortPixelRotationAndSingleImage(t *testing.T) {
	origBytes := makeMarkerCornerJPEG(t, 40, 20)
	origB64 := base64.StdEncoding.EncodeToString(origBytes)

	// 1. Direct rotation test for 90, 180, 270 clockwise: dimensions & red quadrant position.
	for _, tc := range []struct {
		deg    int
		wantW  int
		wantH  int
		checkX int
		checkY int
	}{
		{deg: 90, wantW: 20, wantH: 40, checkX: 15, checkY: 5},   // top-left -> top-right
		{deg: 180, wantW: 40, wantH: 20, checkX: 35, checkY: 15}, // top-left -> bottom-right
		{deg: 270, wantW: 20, wantH: 40, checkX: 5, checkY: 35},  // top-left -> bottom-left
	} {
		rotBytes, rw, rh, err := rotateRasterImageBytesJPEG(origBytes, tc.deg, 95)
		if err != nil {
			t.Fatalf("rotate %d: %v", tc.deg, err)
		}
		if rw != tc.wantW || rh != tc.wantH {
			t.Fatalf("rotate %d dims = %dx%d, want %dx%d", tc.deg, rw, rh, tc.wantW, tc.wantH)
		}
		img, _, err := image.Decode(bytes.NewReader(rotBytes))
		if err != nil {
			t.Fatalf("decode rotated %d: %v", tc.deg, err)
		}
		r, _, b, _ := img.At(tc.checkX, tc.checkY).RGBA()
		if r>>8 < 180 || b>>8 > 80 {
			t.Fatalf("rotate %d marker quadrant at (%d,%d) not red: r=%d b=%d", tc.deg, tc.checkX, tc.checkY, r>>8, b>>8)
		}
	}

	// 2. Single-page image with samePageOrder==true and rotationDeg==90 MUST NOT skip pixel rotation!
	store := &recordingStore{}
	rendered := []RenderedPageMeta{{
		PageIndex: 1, SourceFileIndex: 0, WidthPx: 40, HeightPx: 20, RotationDeg: 0,
		Base64Full: origB64, Base64Preview: origB64,
	}}
	out, err := rewriteSortedAndRotatedRenderedPages(context.Background(), store, "rot-set", rendered, []int{0}, map[int]int{0: 90})
	if err != nil {
		t.Fatalf("rewriteSortedAndRotatedRenderedPages: %v", err)
	}
	if len(out) != 1 || out[0].WidthPx != 20 || out[0].HeightPx != 40 || out[0].RotationDeg != 0 {
		t.Fatalf("single-page rotation metadata wrong: %+v", out[0])
	}
	storedFull := store.objects[SubmissionPageKey("rot-set", 1, "full")]
	cfg, _, err := image.DecodeConfig(bytes.NewReader(storedFull))
	if err != nil || cfg.Width != 20 || cfg.Height != 40 {
		t.Fatalf("stored rotated full image dims = %dx%d err=%v, want 20x40", cfg.Width, cfg.Height, err)
	}

	// 3. End-to-end maybeAutoSortRenderedPages on a single image with samePageOrder==true + rotationDeg==90!
	pg := testpg.Open(t)
	ctx := context.Background()
	ownerID, provID, batchID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	box, err := crypto.NewSecretBox(strings.Repeat("b", 64))
	if err != nil {
		t.Fatal(err)
	}
	encKey, _ := box.Seal("sk-rot", provID)
	_, _ = pg.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'rot_t','teacher','h',$2::jsonb,now())`, ownerID, `{"providerId":"`+provID+`"}`)
	_, _ = pg.Pool.Exec(ctx, `INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-rot',$3,false,'off',now())`, provID, ownerID, encKey)
	localStore, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	w := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: localStore, AutoSortPages: true,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"pages": []map[string]any{{"index": 0, "suggestedOrder": 1, "rotationDeg": 90, "confidence": 0.95}},
				})
				return &agent.RunResult{Data: v}, verr
			},
		},
	}
	srcJSON := json.RawMessage(`[{"name":"sideways.jpg","mime":"image/jpeg","orderConfirmed":false}]`)
	sortedOut, err := w.maybeAutoSortRenderedPages(ctx, &sqlcgen.UpdateSubmissionClaimRow{SourceFiles: srcJSON}, sqlcgen.Batch{ID: batchID, OwnerID: ownerID, ProviderID: &provID}, "single-rot-set", rendered)
	if err != nil {
		t.Fatalf("maybeAutoSortRenderedPages single image: %v", err)
	}
	if len(sortedOut) != 1 || sortedOut[0].WidthPx != 20 || sortedOut[0].HeightPx != 40 {
		t.Fatalf("maybeAutoSortRenderedPages skipped single-image rotation: %+v", sortedOut)
	}
	diskFull, err := localStore.Get(ctx, SubmissionPageKey("single-rot-set", 1, "full"), 1024*1024)
	if err != nil {
		t.Fatalf("read rotated single page from store: %v", err)
	}
	diskCfg, _, err := image.DecodeConfig(bytes.NewReader(diskFull))
	if err != nil || diskCfg.Width != 20 || diskCfg.Height != 40 {
		t.Fatalf("disk rotated single page dims = %dx%d err=%v, want 20x40", diskCfg.Width, diskCfg.Height, err)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2_TeacherConfirmedQuestionLevelAndAnchorBlockers(t *testing.T) {
	subID := "sub-1"
	genAt := "2027-01-01T10:00:00.000Z"
	updAt := "2027-01-01T10:05:00.000Z"

	// Editing Q1 (TeacherConfirmed=true) bumps UpdatedAt, but untouched Q2 (ai_generated) MUST NOT be washed!
	dsMixed := DraftStandard{
		Status: "ready", SourceSubmissionID: &subID, GeneratedAt: &genAt, UpdatedAt: updAt,
		Questions: []DraftStandardQuestion{
			{SlotID: "slot_1_1", No: "1", Kind: "fill", MaxScore: 4, AnswerLatex: "5", AnswerSource: "teacher", TeacherConfirmed: true},
			{SlotID: "slot_2_2", No: "2", Kind: "fill", MaxScore: 4, AnswerLatex: "8", AnswerSource: "ai_generated", TeacherConfirmed: false},
			{SlotID: "slot_3_3", No: "3", Kind: "fill", MaxScore: 4, AnswerLatex: "9", AnalysisLatex: "[多窗口定锚答案冲突待核]", AnswerSource: "teacher", TeacherConfirmed: true},
		},
	}
	// With SolveBeforeGrade=false, ONLY clean teacher-confirmed Q1 survives (Q2 unconfirmed & Q3 conflict-tagged excluded!).
	activeOff := activeDraftStandardForBatch(sqlcgen.Batch{SolveBeforeGrade: false, DraftStandard: mustMarshalNoEscape(dsMixed)})
	if activeOff == nil || len(activeOff.Questions) != 1 || activeOff.Questions[0].No != "1" {
		t.Fatalf("expected only clean teacher-confirmed Q1 active when SolveBeforeGrade=false, got %+v", activeOff)
	}
	// With SolveBeforeGrade=true, Q1 is "teacher", Q2 & Q3 remain "ai_generated" (Q3 conflict blocks washing).
	stdsOn := buildDraftOnlyStandards(&dsMixed)
	if len(stdsOn) != 3 || stdsOn[0].AnswerSource != "teacher" || stdsOn[1].AnswerSource != "ai_generated" || stdsOn[2].AnswerSource != "ai_generated" || !stdsOn[2].HasConflict {
		t.Fatalf("unexpected per-question AnswerSource preservation: %+v", stdsOn)
	}

	// If NO question is clean-confirmed, bumping UpdatedAt still keeps isUneditedAutoAnchoredDraft == true.
	dsUnconfirmedBumped := DraftStandard{
		Status: "ready", SourceSubmissionID: &subID, GeneratedAt: &genAt, UpdatedAt: updAt,
		Questions: []DraftStandardQuestion{
			{SlotID: "slot_1_1", No: "1", Kind: "fill", MaxScore: 4, AnswerLatex: "5", AnswerSource: "ai_generated"},
			{SlotID: "slot_2_2", No: "2", Kind: "fill", MaxScore: 4, AnswerLatex: "8", AnalysisLatex: UnverifiedGeometryAnchorTag, AnswerSource: "teacher", TeacherConfirmed: true},
		},
	}
	if !isUneditedAutoAnchoredDraft(&dsUnconfirmedBumped) {
		t.Fatal("bumping UpdatedAt without any clean TeacherConfirmed question must not wash auto-anchored draft")
	}

	// collectDraftAnchorBlockers detects conflict, unverified geometry, and missing answer.
	blockers := collectDraftAnchorBlockers([]DraftStandardQuestion{
		{No: "1", AnswerLatex: "A", AnalysisLatex: "[多窗口定锚答案冲突待核]"},
		{No: "2", AnswerLatex: "k", AnalysisLatex: UnverifiedGeometryAnchorTag},
		{No: "3", AnswerLatex: ""},
		{No: "4", AnswerLatex: "B", AnalysisLatex: "正常解析"},
	})
	if len(blockers) != 3 {
		t.Fatalf("expected 3 anchor blockers (conflict, unverified geo, empty answer), got %v", blockers)
	}
}
