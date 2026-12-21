package prompts_test

import (
	"context"
	"net/http"
	"testing"
	"time"
)

func TestPrompts_ListRejectsEmptyAndDuplicateScopeQuery(t *testing.T) {
	f := newFixture(t)
	teacher := f.seedUser("u-t-scope", "teacher_scope", "teacher", "TeacherScope_123!")

	if rec := f.doJSON(http.MethodGet, "/prompt-templates?scope=", nil, teacher); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty ?scope=, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.doJSON(http.MethodGet, "/prompt-templates?scope=grade&scope=extract", nil, teacher); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for duplicate ?scope=, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.doJSON(http.MethodGet, "/prompt-templates?scope=grade&scope=invalid", nil, teacher); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for duplicate invalid ?scope=, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.doJSON(http.MethodGet, "/prompt-templates?scope=grade", nil, teacher); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid ?scope=grade, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestPrompts_DeleteClearsMixedCaseIDsWithCCollation(t *testing.T) {
	f := newFixture(t)
	teacher := f.seedUser("u-t-coll", "teacher_coll", "teacher", "TeacherColl_123!")

	rec := f.doJSON(http.MethodPost, "/prompt-templates", map[string]any{
		"scope": "grade",
		"name":  "Collation Template",
		"body":  "grading body",
	}, teacher)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create template: %d %s", rec.Code, rec.Body.String())
	}
	tpl := decode[struct {
		ID string `json:"id"`
	}](t, rec)

	now := time.Now().UTC()
	for _, bid := range []string{"bA", "ba", "b-1"} {
		_, err := f.pg.Pool.Exec(context.Background(),
			`INSERT INTO batches (id, owner_id, title, prompt_template_id, created_at)
			 VALUES ($1, 'u-t-coll', 'Batch', $2, $3)`,
			bid, tpl.ID, now,
		)
		if err != nil {
			t.Fatalf("insert batch %s: %v", bid, err)
		}
	}

	if delRec := f.doJSON(http.MethodDelete, "/prompt-templates/"+tpl.ID, nil, teacher); delRec.Code != http.StatusNoContent {
		t.Fatalf("delete template failed: %d %s", delRec.Code, delRec.Body.String())
	}

	var remaining int
	if err := f.pg.Pool.QueryRow(context.Background(),
		`SELECT COUNT(*) FROM batches WHERE owner_id = 'u-t-coll' AND prompt_template_id IS NOT NULL`,
	).Scan(&remaining); err != nil {
		t.Fatalf("count remaining: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected all batches prompt_template_id cleared, got %d remaining", remaining)
	}
}
