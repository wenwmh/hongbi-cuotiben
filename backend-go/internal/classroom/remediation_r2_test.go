package classroom_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func httpxListenLocal(t *testing.T) (net.Listener, error) {
	t.Helper()
	return net.Listen("tcp", "127.0.0.1:0")
}

func TestR2_HistoryLookup_FallbackAnalysis_6CTEPushdown_Embed_UndoHook_And_StrictJSON(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	f.seedUser("admin-1", "adm_r2", "admin", "AdminPass!2026", false)
	f.seedUser("teacher-1", "tea_r2", "teacher", "Teacher1!2026", false)
	f.seedUser("stu-chat", "stu_chat_pref", "student", "Student1!2026", false)
	f.seedUser("stu-off", "stu_emb_off", "student", "Student2!2026", false)

	cT1 := f.loginAs("tea_r2", "Teacher1!2026")
	cStuChat := f.loginAs("stu_chat_pref", "Student1!2026")
	cStuOff := f.loginAs("stu_emb_off", "Student2!2026")

	// Register UndoInvalidator callback on httpx Server (R2 P1-5 zero-whitelist-overlap hook).
	var undoMu sync.Mutex
	var invalidatedIDs []string
	httpx.SetM3CUndoInvalidator(f.srv, func(resultIDs []string) {
		undoMu.Lock()
		invalidatedIDs = append(invalidatedIDs, resultIDs...)
		undoMu.Unlock()
	})

	// Configure R2 P2-3 providers & student prefs:
	// - prov-chat-only: student's preferred chat provider WITHOUT embedding_model
	// - prov-shared-emb: shared provider WITH embedding_model
	// - stu-chat has embeddingMode="auto" & providerId="prov-chat-only" -> MUST still enqueue index_vectors via shared embedding provider!
	// - stu-off has embeddingMode="off" -> MUST NOT enqueue index_vectors!
	now := time.Now().UTC()
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, embedding_model, encrypted_key, shared, created_at)
		VALUES ('prov-chat-only', 'admin-1', 'ChatOnly', 'openai-completions', 'https://api.example.com/v1', 'gpt-4o', NULL, 'enc', true, $1),
		       ('prov-shared-emb', 'admin-1', 'SharedEmb', 'openai-completions', 'https://api.example.com/v1', 'gpt-4o', 'text-embedding-3-small', 'enc', true, $1)`, now)
	f.mustExec(`UPDATE users SET prefs = '{"embeddingMode":"auto","providerId":"prov-chat-only"}'::jsonb WHERE id = 'stu-chat'`)
	f.mustExec(`UPDATE users SET prefs = '{"embeddingMode":"off"}'::jsonb WHERE id = 'stu-off'`)

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "R2全量销项班"}, cT1, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cStuChat, nil)
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cStuOff, nil)

	// Seed pool question + paper with <, >, & in analysisLatex to verify SetEscapeHTML(false) & fallback restoration.
	const authAnalysis = "标准解析: 当 $x < 2$ 且 $x > -1$ 时，$f(x) & g(x)$ 单调递减"
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, created_at, updated_at)
		VALUES ('q-r2', 'teacher-1', 'verified', '数学', 'written', 10, '外接球与导数综合题 $x < 2$', 'x=1', $1, $2, $2)`, authAnalysis, now)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-r2', 'teacher-1', 'R2综合卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":50}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq-r2', 'p-r2', 'q-r2', 'teacher-1', 0, '1', 10, $1, $1)`, now)

	// Exam 1 (showAnswers = true) with 1 attachment -> verify R2 P2-1 SourceAsset JSON omits "sha256"!
	asgn1Rec := f.doMultipart("/api/assignments", map[string]any{
		"classId": cls.ID, "title": "一轮开卷测", "paperId": "p-r2", "showAnswers": true,
	}, []multipartFileSpec{{Field: "attachments", Filename: "att.png", Mime: "image/png", Data: tinyPNG}}, cT1)
	if asgn1Rec.Code != http.StatusCreated {
		t.Fatalf("create asgn1: %d %s", asgn1Rec.Code, asgn1Rec.Body.String())
	}
	if strings.Contains(asgn1Rec.Body.String(), `"sha256"`) {
		t.Fatalf("R2 P2-1 violation: SourceAsset leaked extra sha256 field: %s", asgn1Rec.Body.String())
	}
	asgn1 := decodeRec[classroom.AssignmentDetailView](t, asgn1Rec)

	for _, c := range []*http.Cookie{cStuChat, cStuOff} {
		f.doMultipart("/api/student/assignments/"+asgn1.ID+"/submit", map[string]any{"note": "a < b & c > d"}, []multipartFileSpec{
			{Field: "files", Filename: "s.png", Mime: "image/png", Data: tinyPNG},
		}, c)
	}
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/grade", nil, cT1, nil)
	var subChat1, subOff1 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-chat'`, asgn1.ID).Scan(&subChat1)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-off'`, asgn1.ID).Scan(&subOff1)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 0, max_score = 10 WHERE id IN ($1, $2)`, subChat1, subOff1)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1`, asgn1.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-chat-1', $1, 'pq-r2', 'q-r2', 'pq-r2', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', 'x=9', 'AI简短评语不可污染标准解析', now()),
		       ('qr-off-1',  $2, 'pq-r2', 'q-r2', 'pq-r2', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', 'x=8', 'AI评语2', now())`, subChat1, subOff1)

	ret1 := f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/return", nil, cT1, nil)
	if ret1.Code != http.StatusOK {
		t.Fatalf("return asgn1: %d %s", ret1.Code, ret1.Body.String())
	}

	// Verify R2 P2-3: index_vectors enqueued ONLY for stu-chat, NEVER for stu-off!
	rows, err := f.pg.Pool.Query(ctx, `SELECT args FROM river_job WHERE kind = 'index_vectors'`)
	if err != nil {
		t.Fatalf("query river_job: %v", err)
	}
	var idxOwners []string
	for rows.Next() {
		var raw []byte
		_ = rows.Scan(&raw)
		var args classroom.IndexVectorsJobArgs
		_ = json.Unmarshal(raw, &args)
		idxOwners = append(idxOwners, args.OwnerID)
	}
	rows.Close()
	if len(idxOwners) != 1 || idxOwners[0] != "stu-chat" {
		t.Fatalf("expected index_vectors enqueued strictly for stu-chat (not stu-off), got %v", idxOwners)
	}

	// Verify R2 P1-5: OnInvalidateUndo received qr-chat-1 and qr-off-1!
	undoMu.Lock()
	gotUndo := strings.Join(invalidatedIDs, ",")
	undoMu.Unlock()
	if !strings.Contains(gotUndo, "qr-chat-1") || !strings.Contains(gotUndo, "qr-off-1") {
		t.Fatalf("expected OnInvalidateUndo to receive returned result IDs, got %q", gotUndo)
	}

	var mChatID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT id FROM mistakes WHERE owner_id = 'stu-chat'`).Scan(&mChatID)

	asgn2 := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "二轮闭卷测", "paperId": "p-r2", "showAnswers": false,
	}, cT1, nil))
	f.doMultipart("/api/student/assignments/"+asgn2.ID+"/submit", nil, []multipartFileSpec{
		{Field: "files", Filename: "s2.png", Mime: "image/png", Data: tinyPNG},
	}, cStuChat)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/grade", nil, cT1, nil)
	var subChat2 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-chat'`, asgn2.ID).Scan(&subChat2)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 0, max_score = 10 WHERE id = $1`, subChat2)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 'stu-chat'`, asgn2.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-chat-2', $1, 'pq-r2', 'q-r2', 'pq-r2', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', 'x=7', '闭卷评语', now())`, subChat2)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/return", nil, cT1, nil)

	// R2 P1-1(a): After Exam 2 merge, question_result_id='qr-chat-2' and old 'qr-chat-1' lives ONLY in history_result_ids.
	assertHistory := func(want int) {
		t.Helper()
		list := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cStuChat, nil))
		if len(list) != 1 || len(list[0].HistoryResultIDs) != want || (want == 1 && list[0].HistoryResultIDs[0] != "qr-chat-1") || list[0].AnalysisLatex != "" || list[0].Source == nil || list[0].Source.ShowAnswers {
			t.Fatalf("unexpected history or hidden answers: %+v", list)
		}
	}
	f.mustExec(`UPDATE mistakes SET history_result_ids = history_result_ids || '["qr-off-1","qr-chat-1"]'::jsonb WHERE id=$1`, mChatID)
	assertHistory(1)
	f.mustExec(`UPDATE assignment_submissions SET state='graded' WHERE assignment_id=$1 AND student_id='stu-chat'`, asgn1.ID)
	assertHistory(0)
	f.mustExec(`UPDATE assignment_submissions SET state='returned' WHERE assignment_id=$1 AND student_id='stu-chat'`, asgn1.ID)
	f.mustExec(`DELETE FROM memberships WHERE student_id='stu-chat' AND class_id=$1`, cls.ID)
	revoked := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?questionResultId=qr-chat-1", nil, cStuChat, nil))
	if len(revoked) != 0 {
		t.Fatal("history visible after leaving class")
	}
	f.mustExec(`INSERT INTO memberships (id,class_id,student_id,joined_at) VALUES ('rejoin',$1,'stu-chat',now())`, cls.ID)
	f.mustExec(`UPDATE mistakes SET history_result_ids='["qr-chat-1","qr-chat-2"]'::jsonb WHERE id=$1`, mChatID)
	// Attach student-only figure to M1; teacher figure endpoint for OLD result qr-chat-1 MUST return 200 OK (not 404)!
	cropKey := "figures/r2-stu-crop.png"
	_ = f.store.Put(ctx, cropKey, tinyPNG)
	f.mustExec(`UPDATE mistakes SET figure_image_key = $1, figure_mode = 'image' WHERE id = $2`, cropKey, mChatID)
	figOldRec := f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students/stu-chat/mistakes/qr-chat-1/figure", nil, cT1, nil)
	if figOldRec.Code != http.StatusOK {
		t.Fatalf("R2 P1-1 failed: old result figure returned %d: %s", figOldRec.Code, figOldRec.Body.String())
	}

	// R2 P1-3: Exam 2 had showAnswers=false so mistakes.analysis_latex is currently "".
	// Now teacher overrides Exam 2 ('qr-chat-2') to 'correct' and explicitly re-returns stu-chat on Exam 2 ->
	// pruneCorrectAttemptTx MUST roll back to Exam 1 ('qr-chat-1') and restore authAnalysis (NOT 'AI简短评语不可污染标准解析')!
	f.mustExec(`UPDATE question_results SET verdict = 'correct', score = 10 WHERE id = 'qr-chat-2'`)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/return", map[string]any{"studentIds": []string{"stu-chat"}}, cT1, nil)

	var restoredAnal string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, mChatID).Scan(&restoredAnal)
	if restoredAnal != authAnalysis {
		t.Fatalf("R2 P1-3 failed: expected authoritative analysis %q after prune rollback, got %q", authAnalysis, restoredAnal)
	}

	// R2 P1-1(b) & FK Liveness: Re-fail Exam 2 (attemptCount=2), delete pool question 'q-r2' & paper_question 'pq-r2' (FK ON DELETE SET NULL),
	// then override OLD attempt 'qr-chat-1' to 'correct' and re-return Exam 1 -> MUST find via history_result_ids and prune without 23503 FK error!
	f.mustExec(`UPDATE question_results SET verdict = 'wrong', score = 0 WHERE id = 'qr-chat-2'`)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/return", map[string]any{"studentIds": []string{"stu-chat"}}, cT1, nil)
	f.mustExec(`DELETE FROM paper_items WHERE id = 'pq-r2'`)
	f.mustExec(`DELETE FROM questions WHERE id = 'q-r2'`)
	f.mustExec(`UPDATE question_results SET verdict = 'correct', score = 10 WHERE id = 'qr-chat-1'`)
	if r := f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/return", map[string]any{"studentIds": []string{"stu-chat"}}, cT1, nil); r.Code != http.StatusOK {
		t.Fatalf("re-return after pool question deletion & old attempt override failed: %d %s", r.Code, r.Body.String())
	}
	var afterPruneCnt int32
	_ = f.pg.Pool.QueryRow(ctx, `SELECT attempt_count FROM mistakes WHERE id = $1`, mChatID).Scan(&afterPruneCnt)
	if afterPruneCnt != 1 {
		t.Fatalf("expected old attempt qr-chat-1 pruned after question deletion (attempt_count=1), got %d", afterPruneCnt)
	}

	// R2 P1-4 & P2-4②③: 6-CTE pushdown filters, blank ?mistakeId=%20 rejection (400), single-char ?q=球 & >60-char term truncation!
	if r := f.doJSON(http.MethodGet, "/api/student/mistakes?mistakeId=%20", nil, cStuChat, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for blank ?mistakeId=%%20, got %d", r.Code)
	}
	if r := f.doJSON(http.MethodGet, "/api/student/mistakes?questionResultId=%20", nil, cStuChat, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for blank ?questionResultId=%%20, got %d", r.Code)
	}
	if list := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?corrected=true", nil, cStuChat, nil)); len(list) != 0 {
		t.Fatalf("expected 0 corrected mistakes before correction, got %d", len(list))
	}
	singleQ := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?q=球", nil, cStuChat, nil))
	if len(singleQ) != 1 || singleQ[0].MatchMeta == nil || len(singleQ[0].MatchMeta.MatchedTerms) == 0 {
		t.Fatalf("expected single-char ?q=球 to populate matchedTerms, got %+v", singleQ)
	}
	longToken := strings.Repeat("x", 75)
	f.mustExec(`UPDATE mistakes SET stem_latex = stem_latex || ' ' || $1, normalized_text = normalized_text || ' ' || $1 WHERE id = $2`, longToken, mChatID)
	longQ := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?q="+longToken, nil, cStuChat, nil))
	if len(longQ) != 1 || longQ[0].MatchMeta == nil {
		t.Fatalf("expected long token match, got %+v", longQ)
	}
	for _, term := range longQ[0].MatchMeta.MatchedTerms {
		if len([]rune(term)) > 60 {
			t.Fatalf("matchedTerms exceeded schema max(60): len=%d", len([]rune(term)))
		}
	}

	// R1 P2-3 & R2 P2-2: Strict JSON null rejection, exact-case multipart metadata, trailing garbage, and invalid JSON uploadFile.mime!
	for _, badCase := range []struct {
		name   string
		cookie *http.Cookie
		method string
		path   string
		raw    string
	}{
		{"patch_null_title", cT1, http.MethodPatch, "/api/assignments/" + asgn2.ID, `{"title":null}`},
		{"patch_null_showAnswers", cT1, http.MethodPatch, "/api/assignments/" + asgn2.ID, `{"showAnswers":null}`},
		{"mistake_null_favorite", cStuChat, http.MethodPatch, "/api/student/mistakes/" + mChatID, `{"favorite":null}`},
		{"correction_null_image", cStuChat, http.MethodPost, "/api/student/mistakes/" + mChatID + "/corrections", `{"answer":"x=1","image":null}`},
		{"submit_invalid_mime", cStuChat, http.MethodPost, "/api/student/assignments/" + asgn2.ID + "/submit",
			`{"files":[{"name":"a.png","mime":"application/octet-stream","data":"` + base64.StdEncoding.EncodeToString(tinyPNG) + `"}]}`},
	} {
		req := newRawJSONReq(badCase.method, badCase.path, badCase.raw, badCase.cookie)
		rec := serveReq(f, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s expected 400 Bad Request, got %d: %s", badCase.name, rec.Code, rec.Body.String())
		}
	}

	// Multipart metadata trailing token & wrong-case key -> 400!
	for _, badMeta := range []string{
		`{"classId":"` + cls.ID + `","title":"ok"} trailing`,
		`{"ClassId":"` + cls.ID + `","title":"ok"}`,
		`{"classId":"` + cls.ID + `","title":"ok","showAnswers":null}`,
	} {
		rec := doRawMetaMultipart(t, f, "/api/assignments", badMeta, cT1)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("multipart metadata %q expected 400, got %d: %s", badMeta, rec.Code, rec.Body.String())
		}
	}

	// Verify DELETE /api/assignments/:id also triggers OnInvalidateUndo for deleted question_results!
	undoMu.Lock()
	invalidatedIDs = nil
	undoMu.Unlock()
	if delRec := f.doJSON(http.MethodDelete, "/api/assignments/"+asgn2.ID, nil, cT1, nil); delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE asgn2 failed: %d %s", delRec.Code, delRec.Body.String())
	}
	undoMu.Lock()
	delUndo := strings.Join(invalidatedIDs, ",")
	undoMu.Unlock()
	if !strings.Contains(delUndo, "qr-chat-2") {
		t.Fatalf("expected DELETE /assignments/:id to fire OnInvalidateUndo with qr-chat-2, got %q", delUndo)
	}
}
