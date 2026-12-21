package prompts_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	testOrigin = "https://hongbi.test"
	testEncKey = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type fixture struct {
	t      *testing.T
	pg     *testpg.Harness
	server *httpx.Server
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	pg := testpg.Open(t)
	cfg := &config.Config{
		PublicOrigin:      testOrigin,
		CookieSecure:      true,
		Brand:             config.DefaultBrandConfig,
		AllowRegistration: true,
		KeyEncryptionKey:  testEncKey,
	}
	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg,
		Pool:   pg.Pool,
		Box:    box,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	return &fixture{t: t, pg: pg, server: srv}
}

func (f *fixture) seedUser(id, username, role, password string) *http.Cookie {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, $5)`,
		id, username, role, hash, time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		f.t.Fatalf("seedUser %s: %v", username, err)
	}
	rec := f.doJSON(http.MethodPost, "/auth/login", map[string]string{
		"username": username,
		"password": password,
	}, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("login %s failed: status=%d body=%s", username, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatalf("login %s missing session cookie", username)
	return nil
}

func (f *fixture) doRaw(method, path, contentType string, body []byte, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, "/api"+path, rdr)
	req.RemoteAddr = "198.51.100.20:43210"
	req.Header.Set("Origin", testOrigin)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(rec, req)
	return rec
}

func (f *fixture) doJSON(method, path string, payload any, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var raw []byte
	ct := ""
	if payload != nil {
		var err error
		raw, err = json.Marshal(payload)
		if err != nil {
			f.t.Fatalf("marshal: %v", err)
		}
		ct = "application/json"
	}
	return f.doRaw(method, path, ct, raw, cookie)
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("decode (status=%d body=%q): %v", rec.Code, rec.Body.String(), err)
	}
	return v
}

func TestPromptTemplates_LifecycleIsolationAndCascadeDelete(t *testing.T) {
	f := newFixture(t)
	teacherA := f.seedUser("u-ta", "teacher_a", "teacher", "TeacherA_Pass123!")
	teacherB := f.seedUser("u-tb", "teacher_b", "teacher", "TeacherB_Pass123!")
	student := f.seedUser("u-st", "student_a", "student", "StudentA_Pass123!")

	// 1. Auth & role guards
	if rec := f.doJSON(http.MethodGet, "/prompt-templates", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodGet, "/prompt-templates", nil, student); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 student, got %d", rec.Code)
	}

	// 2. Builtin list & scope filtering
	allRec := f.doJSON(http.MethodGet, "/prompt-templates", nil, teacherA)
	if allRec.Code != http.StatusOK {
		t.Fatalf("list failed: %d %s", allRec.Code, allRec.Body.String())
	}
	builtins := decode[[]prompts.TemplateView](t, allRec)
	if len(builtins) != 3 {
		t.Fatalf("expected 3 builtins, got %d", len(builtins))
	}
	for _, b := range builtins {
		if !b.Builtin || b.OwnerID != nil {
			t.Fatalf("expected builtin=true ownerId=nil, got %+v", b)
		}
	}
	if got := len(decode[[]prompts.TemplateView](t, f.doJSON(http.MethodGet, "/prompt-templates?scope=grade", nil, teacherA))); got != 2 {
		t.Fatalf("expected 2 grade builtins, got %d", got)
	}
	if got := len(decode[[]prompts.TemplateView](t, f.doJSON(http.MethodGet, "/prompt-templates?scope=extract_paper", nil, teacherA))); got != 1 {
		t.Fatalf("expected 1 extract_paper builtin, got %d", got)
	}
	if rec := f.doJSON(http.MethodGet, "/prompt-templates?scope=invalid", nil, teacherA); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 invalid scope, got %d", rec.Code)
	}

	// 3. Builtin immutability
	if rec := f.doJSON(http.MethodPatch, "/prompt-templates/builtin-grade-strict", map[string]any{"name": "改名"}, teacherA); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 patch builtin, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodDelete, "/prompt-templates/builtin-grade-strict", nil, teacherA); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 delete builtin, got %d", rec.Code)
	}

	// 4. NUL-byte validation
	for _, badBody := range []map[string]any{
		{"scope": "grade", "name": "bad\x00name", "body": "ok"},
		{"scope": "grade", "name": "ok", "description": "bad\x00desc", "body": "ok"},
		{"scope": "grade", "name": "ok", "body": "bad\x00body"},
	} {
		if rec := f.doJSON(http.MethodPost, "/prompt-templates", badBody, teacherA); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for NUL body %v, got %d", badBody, rec.Code)
		}
	}

	// 5. Create grade & extract templates
	cGrade := f.doJSON(http.MethodPost, "/prompt-templates", map[string]any{
		"scope": "grade",
		"name":  "严审批改模板",
		"body":  "每一步代数变形都必须校验。",
	}, teacherA)
	if cGrade.Code != http.StatusCreated {
		t.Fatalf("create grade template failed: %d %s", cGrade.Code, cGrade.Body.String())
	}
	tplGrade := decode[prompts.TemplateView](t, cGrade)
	if tplGrade.Builtin || tplGrade.OwnerID == nil || *tplGrade.OwnerID != "u-ta" {
		t.Fatalf("unexpected created template: %+v", tplGrade)
	}

	cExtract := f.doJSON(http.MethodPost, "/prompt-templates", map[string]any{
		"scope": "extract_paper",
		"name":  "提取保真模板",
		"body":  "严格保留原始分值与配图。",
	}, teacherA)
	if cExtract.Code != http.StatusCreated {
		t.Fatalf("create extract template failed: %d %s", cExtract.Code, cExtract.Body.String())
	}
	tplExtract := decode[prompts.TemplateView](t, cExtract)

	// 6. Strict PATCH rejects empty object & unknown fields, accepts valid patch
	if rec := f.doJSON(http.MethodPatch, "/prompt-templates/"+tplGrade.ID, map[string]any{}, teacherA); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 empty patch, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPatch, "/prompt-templates/"+tplGrade.ID, map[string]any{"scope": "extract_paper"}, teacherA); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 unknown scope patch, got %d", rec.Code)
	}
	pRec := f.doJSON(http.MethodPatch, "/prompt-templates/"+tplGrade.ID, map[string]any{
		"name":        "严审批改模板 V2",
		"description": "补充说明",
	}, teacherA)
	if pRec.Code != http.StatusOK {
		t.Fatalf("patch failed: %d %s", pRec.Code, pRec.Body.String())
	}
	if patched := decode[prompts.TemplateView](t, pRec); patched.Name != "严审批改模板 V2" || patched.Description != "补充说明" {
		t.Fatalf("unexpected patched view: %+v", patched)
	}

	// 7. Clone: reject null/""/123/[], accept empty body and {} and custom name
	for _, raw := range []string{"null", `""`, "123", "[]"} {
		if rec := f.doRaw(http.MethodPost, "/prompt-templates/"+tplGrade.ID+"/clone", "application/json", []byte(raw), teacherA); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 clone payload %s, got %d", raw, rec.Code)
		}
	}
	cloneNoBody := f.doRaw(http.MethodPost, "/prompt-templates/builtin-grade-homework/clone", "", nil, teacherA)
	if cloneNoBody.Code != http.StatusCreated {
		t.Fatalf("clone builtin without body failed: %d %s", cloneNoBody.Code, cloneNoBody.Body.String())
	}
	clonedBuiltin := decode[prompts.TemplateView](t, cloneNoBody)
	if !strings.HasSuffix(clonedBuiltin.Name, "（副本）") || clonedBuiltin.Builtin {
		t.Fatalf("unexpected cloned builtin: %+v", clonedBuiltin)
	}
	if rec := f.doRaw(http.MethodPost, "/prompt-templates/"+tplGrade.ID+"/clone", "application/json", []byte(`{}`), teacherA); rec.Code != http.StatusCreated {
		t.Fatalf("clone with {} failed: %d %s", rec.Code, rec.Body.String())
	}

	// 8. Cross-teacher isolation
	if got := len(decode[[]prompts.TemplateView](t, f.doJSON(http.MethodGet, "/prompt-templates", nil, teacherB))); got != 3 {
		t.Fatalf("teacherB should only see 3 builtins, got %d", got)
	}
	if rec := f.doJSON(http.MethodPatch, "/prompt-templates/"+tplGrade.ID, map[string]any{"name": "偷改"}, teacherB); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-teacher patch, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodDelete, "/prompt-templates/"+tplGrade.ID, nil, teacherB); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-teacher delete, got %d", rec.Code)
	}
	if rec := f.doRaw(http.MethodPost, "/prompt-templates/"+tplGrade.ID+"/clone", "", nil, teacherB); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-teacher clone, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPost, "/prompt-templates/preview", map[string]any{
		"scope":      "grade",
		"templateId": tplGrade.ID,
	}, teacherB); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-teacher preview, got %d", rec.Code)
	}

	// 9. Preview composition & scope mismatch validation
	prevRec := f.doJSON(http.MethodPost, "/prompt-templates/preview", map[string]any{
		"scope":        "grade",
		"templateId":   tplGrade.ID,
		"instructions": "第 18 题要求写出定义域",
	}, teacherA)
	if prevRec.Code != http.StatusOK {
		t.Fatalf("preview failed: %d %s", prevRec.Code, prevRec.Body.String())
	}
	prev := decode[prompts.PreviewResult](t, prevRec)
	if prev.ResolvedName != "严审批改模板 V2" ||
		!strings.Contains(prev.Prompt, "【系统安全与输出契约】") ||
		!strings.Contains(prev.Prompt, "【评分口径模板】") ||
		!strings.Contains(prev.Prompt, "【本次补充要求】") ||
		!strings.Contains(prev.Prompt, "第 18 题要求写出定义域") ||
		!strings.Contains(prev.Prompt, "submit_result") {
		t.Fatalf("unexpected preview result: %+v", prev)
	}
	if rec := f.doJSON(http.MethodPost, "/prompt-templates/preview", map[string]any{
		"scope":      "extract_paper",
		"templateId": tplGrade.ID,
	}, teacherA); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 scope mismatch preview, got %d", rec.Code)
	}

	// 10. Atomic DELETE cascade across batches, papers, and users.prefs
	ctx := context.Background()
	now := time.Date(2026, 4, 2, 0, 0, 0, 0, time.UTC)
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, prompt_template_id, created_at) VALUES ('b-1', 'u-ta', 'B1', $1, $2)`,
		tplGrade.ID, now,
	); err != nil {
		t.Fatalf("seed batch: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, source_files, status, prompt_template_id, created_at, updated_at)
		 VALUES ('p-1', 'u-ta', 'P1', '[]'::jsonb, 'done', $1, $2, $2)`,
		tplExtract.ID, now,
	); err != nil {
		t.Fatalf("seed paper: %v", err)
	}
	if rec := f.doJSON(http.MethodPatch, "/me/prefs", map[string]any{
		"defaultGradePromptId":   tplGrade.ID,
		"defaultExtractPromptId": tplExtract.ID,
	}, teacherA); rec.Code != http.StatusOK {
		t.Fatalf("patch prefs failed: %d %s", rec.Code, rec.Body.String())
	}

	if rec := f.doJSON(http.MethodDelete, "/prompt-templates/"+tplGrade.ID, nil, teacherA); rec.Code != http.StatusNoContent {
		t.Fatalf("delete grade template failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.doJSON(http.MethodDelete, "/prompt-templates/"+tplExtract.ID, nil, teacherA); rec.Code != http.StatusNoContent {
		t.Fatalf("delete extract template failed: %d %s", rec.Code, rec.Body.String())
	}

	var batchTpl, paperTpl *string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT prompt_template_id FROM batches WHERE id = 'b-1'`).Scan(&batchTpl); err != nil {
		t.Fatalf("query batch: %v", err)
	}
	if batchTpl != nil {
		t.Fatalf("expected batch prompt_template_id=NULL after delete, got %q", *batchTpl)
	}
	if err := f.pg.Pool.QueryRow(ctx, `SELECT prompt_template_id FROM papers WHERE id = 'p-1'`).Scan(&paperTpl); err != nil {
		t.Fatalf("query paper: %v", err)
	}
	if paperTpl != nil {
		t.Fatalf("expected paper prompt_template_id=NULL after delete, got %q", *paperTpl)
	}
	meView := decode[httpx.UserView](t, f.doJSON(http.MethodGet, "/me", nil, teacherA))
	if meView.Prefs.DefaultGradePromptID != "" || meView.Prefs.DefaultExtractPromptID != "" {
		t.Fatalf("expected default prompt prefs cleared after delete, got %+v", meView.Prefs)
	}
}
