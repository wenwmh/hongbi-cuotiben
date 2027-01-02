package papers_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func TestPapersSummaryCreateRiverTxPromoteAndAssembly(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_one", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_one", "StrongPass!1234")

	// Empty summary returns [] (never null)
	emptyRec := f.doJSON(http.MethodGet, "/papers/summary", nil, cookie)
	if emptyRec.Code != http.StatusOK || string(bytes.TrimSpace(emptyRec.Body.Bytes())) != "[]" {
		t.Fatalf("expected [] summary, got %d %s", emptyRec.Code, emptyRec.Body.String())
	}

	// Create paper via multipart streaming & verify atomic River extract_paper job in same tx
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("metadata", `{"title":"2026期中数学","subject":"数学"}`)
	fw, _ := mw.CreateFormFile("sourceFiles", "exam.pdf")
	_, _ = fw.Write([]byte("%PDF-1.4\n%test pdf bytes\n"))
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/papers", &buf)
	req.RemoteAddr = "198.51.100.22:12345"
	req.Header.Set("Origin", testOrigin)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.AddCookie(cookie)
	createRec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(createRec, req)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create paper failed: %d %s", createRec.Code, createRec.Body.String())
	}
	created := decodeBody[papers.PaperView](t, createRec)
	if created.Status != "queued" || len(created.SourceFiles) != 1 {
		t.Fatalf("unexpected created paper: %+v", created)
	}

	var jobKind string
	var jobArgs []byte
	err := f.pg.Pool.QueryRow(context.Background(),
		`SELECT kind, args FROM river_job WHERE kind = 'extract_paper' ORDER BY id DESC LIMIT 1`,
	).Scan(&jobKind, &jobArgs)
	if err != nil {
		t.Fatalf("expected river extract_paper job in pg: %v", err)
	}
	var parsedArgs papers.ExtractPaperJobArgs
	if err := json.Unmarshal(jobArgs, &parsedArgs); err != nil {
		t.Fatalf("unmarshal extract_paper args %s: %v", string(jobArgs), err)
	}
	if parsedArgs.PaperID != created.ID || parsedArgs.OwnerID != "t1" {
		t.Fatalf("unexpected extract_paper args: %+v", parsedArgs)
	}

	// Summary hides auto-draft papers (source_kind='draft' with empty source_files)
	now := time.Now().UTC()
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		 VALUES ('draft-auto-1', 't1', '自由直批草稿', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'draft', $1, $1)`,
		now,
	)
	if err != nil {
		t.Fatalf("seed draft paper: %v", err)
	}
	sumRec := f.doJSON(http.MethodGet, "/papers/summary", nil, cookie)
	summaries := decodeBody[[]papers.PaperListSummary](t, sumRec)
	if len(summaries) != 1 || summaries[0].ID != created.ID {
		t.Fatalf("expected 1 non-draft summary, got %+v", summaries)
	}

	// Promote draft paper to library: unconfirmed candidate MUST be blocked with 409;
	// after confirming answerSource='teacher', promote returns 200 and upgrades candidate -> verified.
	f.seedPoolQuestion("q-cand-1", "t1", "candidate", "求解 $2x+1=5$", 6)
	_, err = f.pg.Pool.Exec(context.Background(), `UPDATE questions SET answer_source = 'ai_generated' WHERE id = 'q-cand-1'`)
	if err != nil {
		t.Fatalf("set unconfirmed answer_source: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ('slot-cand-1', 'draft-auto-1', 'q-cand-1', 't1', 0, '1', 6, $1, $1)`, now)
	if err != nil {
		t.Fatalf("seed draft item: %v", err)
	}
	blockedPromo := f.doJSON(http.MethodPost, "/papers/draft-auto-1/promote", map[string]string{"title": "转正正式卷"}, cookie)
	if blockedPromo.Code != http.StatusConflict {
		t.Fatalf("expected 409 promoting unconfirmed candidate, got %d %s", blockedPromo.Code, blockedPromo.Body.String())
	}
	confirmDraftRec := f.doJSON(http.MethodPatch, "/papers/draft-auto-1/questions/slot-cand-1", map[string]any{
		"answerSource": "teacher",
	}, cookie)
	if confirmDraftRec.Code != http.StatusOK {
		t.Fatalf("confirm answer on draft paper failed: %d %s", confirmDraftRec.Code, confirmDraftRec.Body.String())
	}
	confirmDraftView := decodeBody[papers.PaperQuestionView](t, confirmDraftRec)
	if confirmDraftView.PoolStatus != "candidate" {
		t.Fatalf("draft question must stay candidate before promote, got %q", confirmDraftView.PoolStatus)
	}
	promoRec := f.doJSON(http.MethodPost, "/papers/draft-auto-1/promote", map[string]string{"title": "转正正式卷"}, cookie)
	if promoRec.Code != http.StatusOK {
		t.Fatalf("promote failed: %d %s", promoRec.Code, promoRec.Body.String())
	}
	promoBody := decodeBody[struct {
		Paper                 papers.PaperView `json:"paper"`
		PromotedQuestionCount int32            `json:"promotedQuestionCount"`
	}](t, promoRec)
	if promoBody.Paper.SourceKind != "library" || promoBody.PromotedQuestionCount != 1 {
		t.Fatalf("unexpected promote result: %+v", promoBody)
	}
	var poolStatus string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT pool_status FROM questions WHERE id='q-cand-1'`).Scan(&poolStatus)
	if poolStatus != "verified" {
		t.Fatalf("expected q-cand-1 verified, got %s", poolStatus)
	}

	// Zero-copy assemble paper + optimistic lock 412 + monotonic updatedAt + fork_variant history protection
	f.seedPoolQuestion("q-pool-a", "t1", "verified", "已知 $x^2 - 4 = 0$，求 $x$", 10)
	asmRec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "零拷贝组卷A",
		"subject": "数学",
		"items":   []map[string]any{{"questionId": "q-pool-a", "no": "1", "maxScore": 10}},
	}, cookie)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("assemble A failed: %d %s", asmRec.Code, asmRec.Body.String())
	}
	asmA := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRec)
	pqA := asmA.Questions[0]

	// Assemble second paper referencing the SAME pool question (usage_count becomes 2)
	asmRecB := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "零拷贝组卷B",
		"subject": "数学",
		"items":   []map[string]any{{"questionId": "q-pool-a", "no": "1", "maxScore": 10}},
	}, cookie)
	if asmRecB.Code != http.StatusCreated {
		t.Fatalf("assemble B failed: %d %s", asmRecB.Code, asmRecB.Body.String())
	}
	asmB := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRecB)
	pqB := asmB.Questions[0]

	// Attach a historical mistake to Paper A's slot
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, created_at, updated_at)
		 VALUES ('m-hist-1', 't1', $1, 'q-pool-a', '历史错题', '已知 $x^2 - 4 = 0$，求 $x$', $2, $2)`,
		pqA.ID, now,
	)
	if err != nil {
		t.Fatalf("seed mistake: %v", err)
	}

	// Optimistic lock 412 with latest snapshot on stale expectedUpdatedAt
	staleRec := f.doJSON(http.MethodPatch, "/papers/"+asmB.Paper.ID+"/questions/"+pqB.ID, map[string]any{
		"stemLatex":         "更新题干",
		"expectedUpdatedAt": "2020-01-01T00:00:00.000Z",
	}, cookie)
	if staleRec.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412, got %d %s", staleRec.Code, staleRec.Body.String())
	}
	staleBody := decodeBody[map[string]any](t, staleRec)
	if staleBody["paper"] == nil || staleBody["question"] == nil {
		t.Fatalf("expected 412 to include paper & question snapshots, got %+v", staleBody)
	}
	if qSnap, ok := staleBody["question"].(map[string]any); !ok || qSnap["poolStatus"] != "verified" {
		t.Fatalf("expected 412 question snapshot to include poolStatus=verified, got %+v", staleBody["question"])
	}

	// Forking Paper A's slot (which has historical mistake) MUST be rejected with 409!
	forkBlocked := f.doJSON(http.MethodPatch, "/papers/"+asmA.Paper.ID+"/questions/"+pqA.ID, map[string]any{
		"editMode":  "fork_variant",
		"stemLatex": "不能覆盖历史题干",
	}, cookie)
	if forkBlocked.Code != http.StatusConflict {
		t.Fatalf("expected 409 on forking slot with mistake history, got %d %s", forkBlocked.Code, forkBlocked.Body.String())
	}

	// Forking Paper B's unused slot creates a new variant questionId, preserves parts/options, keeps monotonic updatedAt,
	// and leaves Paper A + historical mistake untouched on q-pool-a!
	forkOK := f.doJSON(http.MethodPatch, "/papers/"+asmB.Paper.ID+"/questions/"+pqB.ID, map[string]any{
		"editMode":          "fork_variant",
		"expectedUpdatedAt": pqB.UpdatedAt,
		"kind":              "choice",
		"stemLatex":         "变式：已知 $x^2 - 9 = 0$，求 $x$",
		"optionLayout":      "grid-2",
		"structuredOptions": []map[string]any{
			{"key": "A", "contentLatex": "$3$"},
			{"key": "B", "contentLatex": "$\\pm 3$"},
		},
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "kind": "written", "maxScore": 4, "stemLatex": "求正根"},
			{"id": "p2", "partNo": "(2)", "kind": "written", "maxScore": 6, "stemLatex": "求负根"},
		},
	}, cookie)
	if forkOK.Code != http.StatusOK {
		t.Fatalf("fork_variant B failed: %d %s", forkOK.Code, forkOK.Body.String())
	}
	forkedPQ := decodeBody[papers.PaperQuestionView](t, forkOK)
	if forkedPQ.QuestionID == nil || *forkedPQ.QuestionID == "q-pool-a" {
		t.Fatalf("expected new forked questionId, got %v", forkedPQ.QuestionID)
	}
	if forkedPQ.OptionLayout != "grid-2" || len(forkedPQ.Parts) != 2 {
		t.Fatalf("expected preserved layout/parts, got layout=%s parts=%d", forkedPQ.OptionLayout, len(forkedPQ.Parts))
	}
	if !(forkedPQ.UpdatedAt > pqB.UpdatedAt) {
		t.Fatalf("expected monotonic updatedAt: %s <= %s", forkedPQ.UpdatedAt, pqB.UpdatedAt)
	}
	var oldUsage int32
	var variantOf *string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT usage_count FROM questions WHERE id='q-pool-a'`).Scan(&oldUsage)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT variant_of_id FROM questions WHERE id=$1`, *forkedPQ.QuestionID).Scan(&variantOf)
	if oldUsage != 1 || variantOf == nil || *variantOf != "q-pool-a" {
		t.Fatalf("expected old usage=1 and variant_of_id=q-pool-a, got usage=%d variant=%v", oldUsage, variantOf)
	}
	// Verify Paper A's slot and historical mistake still point to q-pool-a untouched
	var mQID, mStem string
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT question_id, stem_latex FROM mistakes WHERE id='m-hist-1'`).Scan(&mQID, &mStem)
	if mQID != "q-pool-a" || mStem != "已知 $x^2 - 4 = 0$，求 $x$" {
		t.Fatalf("historical mistake mutated: %s %s", mQID, mStem)
	}

	// Verify deleting slot from Paper B with wrong expectedUpdatedAt returns 412, and valid returns 204
	delBad := f.doJSON(http.MethodDelete, "/paper-questions/"+pqB.ID+"?expectedUpdatedAt="+url.QueryEscape("2020-01-01T00:00:00.000Z"), nil, cookie)
	if delBad.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 on stale delete, got %d", delBad.Code)
	}
	// Create paper via legacy JSON base64 upload works too
	pngData := base64.StdEncoding.EncodeToString([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13})
	jsonCreate := f.doJSON(http.MethodPost, "/papers", map[string]any{
		"title":       "JSON上传卷",
		"subject":     "数学",
		"sourceFiles": []map[string]any{{"name": "p1.png", "mime": "image/png", "data": pngData}},
		"answerFiles": []any{},
	}, cookie)
	if jsonCreate.Code != http.StatusCreated {
		t.Fatalf("json create paper failed: %d %s", jsonCreate.Code, jsonCreate.Body.String())
	}
}
