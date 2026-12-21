package httpx_test

import (
	"context"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestAdminRBACAndUserManagement(t *testing.T) {
	f := newFixture(t, nil)
	f.seedUser("u-admin", "admin_main", "admin", "AdminPass12345!", false, time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC))
	f.seedUser("u-teacher", "teacher_lin", "teacher", "TeacherPass12345!", false, time.Date(2026, 4, 1, 9, 0, 0, 0, time.UTC))
	f.seedUser("u-student", "student_ming", "student", "StudentPass12345!", false, time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))

	adminCookie := f.loginAs("admin_main", "AdminPass12345!")
	teacherCookie := f.loginAs("teacher_lin", "TeacherPass12345!")
	studentCookie := f.loginAs("student_ming", "StudentPass12345!")

	// All admin read routes reject anon (401), teacher (403), student (403)
	for _, ep := range []string{"/admin/overview", "/admin/users", "/admin/classes", "/admin/engines"} {
		if rec := f.do(http.MethodGet, ep, nil, nil, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET %s unauth expected 401, got %d", ep, rec.Code)
		}
		if rec := f.do(http.MethodGet, ep, nil, teacherCookie, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("GET %s teacher expected 403, got %d", ep, rec.Code)
		}
		if rec := f.do(http.MethodGet, ep, nil, studentCookie, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("GET %s student expected 403, got %d", ep, rec.Code)
		}
	}

	// Admin cannot disable or demote self -> 403
	if rec := f.do(http.MethodPatch, "/admin/users/u-admin", map[string]any{"disabled": true}, adminCookie, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("admin self-disable expected 403, got %d", rec.Code)
	}
	if rec := f.do(http.MethodPatch, "/admin/users/u-admin", map[string]any{"role": "teacher"}, adminCookie, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("admin self-demote expected 403, got %d", rec.Code)
	}

	// POST /api/admin/users creates account (201), duplicate -> 409
	createRec := f.do(http.MethodPost, "/admin/users", map[string]any{
		"username": "teacher_new", "password": "NewTeacherPass123!", "role": "teacher",
	}, adminCookie, nil)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /admin/users expected 201, got %d %s", createRec.Code, createRec.Body.String())
	}
	created := decodeJSON[httpx.UserView](t, createRec)
	if created.Username != "teacher_new" || created.Role != "teacher" {
		t.Fatalf("unexpected created user: %+v", created)
	}
	if dup := f.do(http.MethodPost, "/admin/users", map[string]any{
		"username": "teacher_new", "password": "NewTeacherPass123!", "role": "teacher",
	}, adminCookie, nil); dup.Code != http.StatusConflict {
		t.Fatalf("duplicate admin user create expected 409, got %d", dup.Code)
	}

	// PATCH /api/admin/users/:id disables teacher and immediately revokes active sessions
	patchRec := f.do(http.MethodPatch, "/admin/users/u-teacher", map[string]any{"disabled": true}, adminCookie, nil)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH /admin/users/u-teacher failed: %d %s", patchRec.Code, patchRec.Body.String())
	}
	if check := f.do(http.MethodGet, "/me", nil, teacherCookie, nil); check.Code != http.StatusUnauthorized {
		t.Fatalf("disabled teacher's existing session must be revoked (401), got %d", check.Code)
	}
	if missing := f.do(http.MethodPatch, "/admin/users/nonexistent-id", map[string]any{"disabled": true}, adminCookie, nil); missing.Code != http.StatusNotFound {
		t.Fatalf("missing target user expected 404, got %d", missing.Code)
	}
}

// TestAdminSQLAggregationParity reproduces the exact dataset from apps/api/src/admin.test.ts
// and verifies 100% SQL-pushed aggregation parity for /overview, /users, /classes, and /engines.
func TestAdminSQLAggregationParity(t *testing.T) {
	customBrand := config.DefaultBrandConfig
	customBrand.Name = "青岚教研平台"
	customBrand.Mark = "青"

	f := newFixture(t, func(cfg *config.Config) {
		cfg.Brand = customBrand
	})
	ctx := context.Background()
	t0 := time.Date(2026, 4, 2, 8, 0, 0, 0, time.UTC)

	// 6 users: 1 admin, 2 teachers (1 disabled), 3 students (1 disabled) => 4 active, 2 disabled
	f.seedUser("u-admin-1", "admin_main", "admin", "AdminPass12345!", false, time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC))
	f.seedUser("u-teacher-1", "teacher_lin", "teacher", "TeacherPass12345!", false, time.Date(2026, 4, 1, 9, 0, 0, 0, time.UTC))
	f.seedUser("u-student-1", "student_ming", "student", "StudentPass12345!", false, time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	f.seedUser("u-teacher-2", "teacher_wang", "teacher", "TeacherPass12345!", true, time.Date(2026, 4, 2, 8, 1, 0, 0, time.UTC))
	f.seedUser("u-student-2", "student_hua", "student", "StudentPass12345!", false, time.Date(2026, 4, 2, 8, 2, 0, 0, time.UTC))
	f.seedUser("u-student-3", "student_disabled", "student", "StudentPass12345!", true, time.Date(2026, 4, 2, 8, 3, 0, 0, time.UTC))

	adminCookie := f.loginAs("admin_main", "AdminPass12345!")

	// 3 providers: 2 shared + 1 private across 2 API kinds
	plainKeys := []string{"sk-live-secret-openai-991", "sk-live-secret-anthropic-992", "sk-live-secret-private-993"}
	s1, _ := f.box.Seal(plainKeys[0], "p-1")
	s2, _ := f.box.Seal(plainKeys[1], "p-2")
	s3, _ := f.box.Seal(plainKeys[2], "p-3")
	sealedKeys := []string{s1, s2, s3}

	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, embedding_model, encrypted_key, shared, input_cost, output_cost, created_at) VALUES
		 ('p-1', 'u-admin-1', '共享 OpenAI', 'openai-completions', 'https://api.openai.example/v1', 'gpt-5', 'medium', 'text-embedding-3-small', $1, true, 1, 2, '2026-04-02T09:00:00Z'),
		 ('p-2', 'u-admin-1', '共享 Anthropic', 'anthropic-messages', 'https://api.anthropic.example', 'claude-sonnet-4-6', 'low', NULL, $2, true, 3, 15, '2026-04-02T09:10:00Z'),
		 ('p-3', 'u-teacher-1', '教师私有 OpenAI', 'openai-completions', 'https://api.private.example/v1', 'gpt-4.1', 'off', NULL, $3, false, 2, 8, '2026-04-02T09:20:00Z')`,
		s1, s2, s3,
	); err != nil {
		t.Fatalf("seed providers: %v", err)
	}

	// Classes, memberships, papers, batches, assignments, assignment_submissions, submissions, mistakes
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES
		 ('c-1', 'u-teacher-1', '高一（1）班', '111222', '2026-04-01T12:00:00Z'),
		 ('c-2', 'u-teacher-2', '高一（2）班', '333444', '2026-04-03T12:00:00Z')`,
	); err != nil {
		t.Fatalf("seed classes: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES
		 ('m-1', 'c-1', 'u-student-1', $1),
		 ('m-2', 'c-1', 'u-student-2', $1)`, t0,
	); err != nil {
		t.Fatalf("seed memberships: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, source_files, status, created_at, updated_at) VALUES
		 ('paper-1', 'u-teacher-1', '月考数学卷', '[]'::jsonb, 'done', $1, $1)`, t0,
	); err != nil {
		t.Fatalf("seed papers: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, class_id, created_at) VALUES
		 ('b-1', 'u-teacher-1', '批次 A', 'c-1', $1),
		 ('b-2', 'u-admin-1', '批次 B', NULL, $1)`, t0,
	); err != nil {
		t.Fatalf("seed batches: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES
		 ('a-1', 'u-teacher-1', 'c-1', 'b-1', '第一次作业', $1, $1)`, t0,
	); err != nil {
		t.Fatalf("seed assignments: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO assignment_submissions (id, assignment_id, student_id, state, submitted_at, returned_at, updated_at) VALUES
		 ('asub-1', 'a-1', 'u-student-1', 'returned', $1, $1, $1),
		 ('asub-2', 'a-1', 'u-student-2', 'graded', $1, NULL, $1)`, t0,
	); err != nil {
		t.Fatalf("seed assignment_submissions: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at) VALUES
		 ('sub-1', 'b-1', '答卷1', '[]'::jsonb, 'done', $1, $1),
		 ('sub-2', 'b-2', '答卷2', '[]'::jsonb, 'done', $1, $1)`, t0,
	); err != nil {
		t.Fatalf("seed submissions: %v", err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, title, stem_latex, created_at, updated_at) VALUES
		 ('mis-1', 'u-teacher-1', '二次函数错题', 'x^2-4=0', $1, $1)`, t0,
	); err != nil {
		t.Fatalf("seed mistakes: %v", err)
	}

	// Deduplicated question_results ai_meta matching apps/api/src/admin.test.ts:
	// sub-1 (u-teacher-1): call-shared-1 (700, 0.01) + call-extra-1 (150, 0.002) + call-extra-2 (300, 0.003) = 1150, 0.015
	// sub-2 (u-admin-1): legacyMeta counted once across qr-3 & qr-4 = 500, 0.005
	qr1Meta := `{"callId":"call-shared-1","model":"gpt-5","durationMs":1000,"inputTokens":500,"outputTokens":200,"costUsd":0.01,"extraCalls":[{"callId":"call-extra-1","durationMs":300,"inputTokens":100,"outputTokens":50,"costUsd":0.002}]}`
	qr2Meta := `{"callId":"call-shared-1","model":"gpt-5","durationMs":1000,"inputTokens":500,"outputTokens":200,"costUsd":0.01,"extraCalls":[{"callId":"call-extra-1","durationMs":300,"inputTokens":100,"outputTokens":50,"costUsd":0.002},{"callId":"call-extra-2","durationMs":250,"inputTokens":200,"outputTokens":100,"costUsd":0.003}]}`
	legacyMeta := `{"model":"legacy-model","durationMs":800,"inputTokens":400,"outputTokens":100,"costUsd":0.005}`
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO question_results (id, submission_id, order_index, question_no, verdict, score, max_score, status, ai_meta, updated_at) VALUES
		 ('qr-1', 'sub-1', 0, '1', 'wrong', 0, 5, 'ok', $1::jsonb, $4),
		 ('qr-2', 'sub-1', 1, '2', 'correct', 5, 5, 'ok', $2::jsonb, $4),
		 ('qr-3', 'sub-2', 0, '1', 'correct', 5, 5, 'ok', $3::jsonb, $4),
		 ('qr-4', 'sub-2', 1, '2', 'correct', 5, 5, 'ok', $3::jsonb, $4)`,
		qr1Meta, qr2Meta, legacyMeta, t0,
	); err != nil {
		t.Fatalf("seed question_results: %v", err)
	}

	// Runtime auxiliary AI call (950 tokens, 0.0045 USD for u-teacher-1; duplicate callId ignored)
	f.server.AuxUsage().Record("u-teacher-1", "aux-hint-1", 600, 350, 0.0045)
	f.server.AuxUsage().Record("u-teacher-1", "aux-hint-1", 600, 350, 0.0045)

	// 1. Verify GET /api/admin/overview
	ovRec := f.do(http.MethodGet, "/admin/overview", nil, adminCookie, nil)
	if ovRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/overview failed: %d %s", ovRec.Code, ovRec.Body.String())
	}
	ov := decodeJSON[httpx.AdminOverviewResponse](t, ovRec)
	if ov.Users != (httpx.AdminUserCounts{Total: 6, Admins: 1, Teachers: 2, Students: 3, Active: 4, Disabled: 2}) {
		t.Fatalf("unexpected overview.users: %+v", ov.Users)
	}
	if ov.Engines.Total != 3 || ov.Engines.Shared != 2 || ov.Engines.Private != 1 ||
		ov.Engines.ByKind["openai-completions"] != 2 || ov.Engines.ByKind["anthropic-messages"] != 1 {
		t.Fatalf("unexpected overview.engines: %+v", ov.Engines)
	}
	if ov.Teaching != (httpx.AdminTeachingCounts{Classes: 2, Papers: 1, Batches: 2, Assignments: 1, Submissions: 2, Mistakes: 1}) {
		t.Fatalf("unexpected overview.teaching: %+v", ov.Teaching)
	}
	if ov.Usage.TotalTokens != 2600 || math.Abs(ov.Usage.EstimatedCostUsd-0.0245) > 1e-10 {
		t.Fatalf("unexpected overview.usage: %+v (want 2600 / 0.0245)", ov.Usage)
	}
	if ov.Brand != customBrand {
		t.Fatalf("unexpected overview.brand: %+v", ov.Brand)
	}

	// 2. Verify GET /api/admin/users matches overview totals strictly
	usersRec := f.do(http.MethodGet, "/admin/users", nil, adminCookie, nil)
	if usersRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/users failed: %d %s", usersRec.Code, usersRec.Body.String())
	}
	adminUsers := decodeJSON[[]httpx.AdminUserView](t, usersRec)
	if len(adminUsers) != 6 {
		t.Fatalf("expected 6 users, got %d", len(adminUsers))
	}
	var sumTokens int64
	var sumCost float64
	for _, u := range adminUsers {
		sumTokens += u.Stats.TotalTokens
		sumCost += u.Stats.EstimatedCostUsd
	}
	if sumTokens != ov.Usage.TotalTokens || math.Abs(sumCost-ov.Usage.EstimatedCostUsd) > 1e-10 {
		t.Fatalf("overview usage (%d/%f) != sum(admin/users) (%d/%f)",
			ov.Usage.TotalTokens, ov.Usage.EstimatedCostUsd, sumTokens, sumCost)
	}

	// 3. Verify GET /api/admin/classes order & counts
	clsRec := f.do(http.MethodGet, "/admin/classes", nil, adminCookie, nil)
	if clsRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/classes failed: %d %s", clsRec.Code, clsRec.Body.String())
	}
	classes := decodeJSON[[]httpx.AdminClassSummary](t, clsRec)
	if len(classes) != 2 || classes[0].ID != "c-2" || classes[1].ID != "c-1" {
		t.Fatalf("unexpected classes order: %+v", classes)
	}
	c1 := classes[1]
	if c1.OwnerUsername == nil || *c1.OwnerUsername != "teacher_lin" ||
		c1.StudentCount != 2 || c1.AssignmentCount != 1 || c1.SubmittedCount != 2 || c1.ReturnedCount != 1 {
		t.Fatalf("unexpected c-1 summary: %+v", c1)
	}

	// 4. Verify GET /api/admin/engines order, fields, and ZERO key leakage
	engRec := f.do(http.MethodGet, "/admin/engines", nil, adminCookie, nil)
	if engRec.Code != http.StatusOK {
		t.Fatalf("GET /admin/engines failed: %d %s", engRec.Code, engRec.Body.String())
	}
	rawEngines := engRec.Body.String()
	if strings.Contains(rawEngines, "encryptedKey") || strings.Contains(rawEngines, "apiKey") {
		t.Fatalf("response leaked key field name: %s", rawEngines)
	}
	for _, secret := range append(plainKeys, sealedKeys...) {
		if strings.Contains(rawEngines, secret) {
			t.Fatalf("response leaked secret material %q", secret)
		}
	}
	engines := decodeJSON[[]httpx.AdminEngineSummary](t, engRec)
	if len(engines) != 3 || engines[0].ID != "p-2" || engines[1].ID != "p-1" || engines[2].ID != "p-3" {
		t.Fatalf("unexpected engines order (shared DESC, createdAt DESC): %+v", engines)
	}
	if !engines[0].HasAPIKey || engines[0].OwnerUsername == nil || *engines[0].OwnerUsername != "admin_main" {
		t.Fatalf("unexpected engine[0]: %+v", engines[0])
	}
	if engines[0].EmbeddingModel != nil || engines[1].EmbeddingModel == nil || *engines[1].EmbeddingModel != "text-embedding-3-small" {
		t.Fatalf("unexpected embeddingModel nullability: e0=%v e1=%v", engines[0].EmbeddingModel, engines[1].EmbeddingModel)
	}
}
