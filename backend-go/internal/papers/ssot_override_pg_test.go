package papers_test

import (
	"context"
	"encoding/base64"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

// TestPaperGetFullLatexPartScoresOverrideAndModeBFigureNoLeakPG16 verifies:
//  1. R1 P0-2 / R2 P0-1: GET /api/papers/:id renders BOTH questions[].parts AND fullLatex using paper_items.part_scores_override.
//  2. R1 P1-1: POST /api/papers/:id/questions (Mode B with inline figureImage) stores a SINGLE questions/.../figures/photo-* object,
//     returns that exact key in 201 JSON (matching questions.figure_image_key), and leaks zero orphan files under papers/{id}/figures/.
func TestPaperGetFullLatexPartScoresOverrideAndModeBFigureNoLeakPG16(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "t_ssot_ovr", "teacher", "StrongPass!1234")
	cookie := f.login("t_ssot_ovr", "StrongPass!1234")
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

	stmts := []string{
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		 VALUES ('p-ovr', 't1', '分值覆写卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', 'library', $1, $1)`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, created_at, updated_at)
		 VALUES ('q-ovr', 't1', 'verified', '数学', 'written', 10, '综合大题公共条件',
		   '[{"id":"p1","partNo":"(1)","maxScore":4,"stemLatex":"第一小问","figureKind":"geometry","optionsJson":["A. AB","B. AC"],"figureImageKey":"parts/stem"},{"id":"p2","partNo":"(2)","maxScore":6,"stemLatex":"第二小问"}]'::jsonb,
		   '', '', $1, $1)`,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, created_at, updated_at)
		 VALUES ('pi-ovr', 'p-ovr', 'q-ovr', 't1', 0, '18', 15, '{"p1":5,"p2":10}'::jsonb, $1, $1)`,
	}
	for i, s := range stmts {
		if _, err := f.pg.Pool.Exec(ctx, s, now); err != nil {
			t.Fatalf("seed step %d: %v", i, err)
		}
	}

	// 1. GET /api/papers/p-ovr -> both questions[0].parts and fullLatex MUST show overridden 5/10 (never 4/6).
	recGet := f.doJSON(http.MethodGet, "/papers/p-ovr", nil, cookie)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET /papers/p-ovr failed: %d %s", recGet.Code, recGet.Body.String())
	}
	det := decodeBody[papers.PaperDetailView](t, recGet)
	if len(det.Questions) != 1 || len(det.Questions[0].Parts) != 2 {
		t.Fatalf("unexpected questions/parts: %+v", det.Questions)
	}
	part := det.Questions[0].Parts[0]
	if part.FigureKind != "geometry" || part.FigureImageKey == nil || *part.FigureImageKey != "parts/stem" || len(part.OptionsJson) != 2 || part.OptionsJson[0] != "A. AB" {
		t.Fatalf("paper preview lost part options or figure: %+v", part)
	}
	if det.Questions[0].Parts[0].MaxScore != 5 || det.Questions[0].Parts[1].MaxScore != 10 {
		t.Fatalf("expected overridden parts [5,10], got [%v,%v]", det.Questions[0].Parts[0].MaxScore, det.Questions[0].Parts[1].MaxScore)
	}
	if !strings.Contains(det.FullLatex, "[5分]") || !strings.Contains(det.FullLatex, "[10分]") {
		t.Fatalf("fullLatex missed part_scores_override: %s", det.FullLatex)
	}
	if strings.Contains(det.FullLatex, "[4分]") || strings.Contains(det.FullLatex, "[6分]") {
		t.Fatalf("fullLatex leaked default non-overridden part scores: %s", det.FullLatex)
	}

	// 2. POST /api/papers/p-ovr/questions (Mode B with inline PNG) -> single upload, response matches DB, zero papers/*/figures/* leak!
	tinyPNG := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
		0xae, 0x42, 0x60, 0x82,
	}
	recAdd := f.doJSON(http.MethodPost, "/papers/p-ovr/questions", map[string]any{
		"no":          "19",
		"kind":        "written",
		"maxScore":    8,
		"stemLatex":   "带配图新题 $a+b=1$",
		"figureKind":  "illustration",
		"figureMode":  "image",
		"figureImage": map[string]any{"mime": "image/png", "data": base64.StdEncoding.EncodeToString(tinyPNG)},
	}, cookie)
	if recAdd.Code != http.StatusCreated {
		t.Fatalf("POST /papers/p-ovr/questions failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	added := decodeBody[papers.PaperQuestionView](t, recAdd)
	if added.FigureImageKey == nil || !strings.HasPrefix(*added.FigureImageKey, "questions/") {
		t.Fatalf("expected figureImageKey under questions/, got %v", added.FigureImageKey)
	}
	var dbFigKey *string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT figure_image_key FROM questions WHERE id = $1`, *added.QuestionID).Scan(&dbFigKey); err != nil {
		t.Fatalf("query db figure_image_key: %v", err)
	}
	if dbFigKey == nil || *dbFigKey != *added.FigureImageKey {
		t.Fatalf("response figureImageKey %q != DB questions.figure_image_key %v", *added.FigureImageKey, dbFigKey)
	}
	if _, err := f.store.Get(ctx, *added.FigureImageKey, 1024*1024); err != nil {
		t.Fatalf("stored figure not readable: %v", err)
	}
	// Verify zero leaked orphan files under papers/p-ovr/figures/
	orphanDir := filepath.Join(f.dataDir, "papers", "p-ovr", "figures")
	if entries, err := os.ReadDir(orphanDir); err == nil && len(entries) > 0 {
		t.Fatalf("found leaked orphan files under %s: %v", orphanDir, entries)
	}
}
