package extract

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestPG16_RedrawFigure_LiftsIncompleteAndAutoPromotesVerified(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()

	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	pngData := makeSmallPNG(t, 120, 80)

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		args := diagramModelFixture(string(raw))
		quoted, _ := json.Marshal(args)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v2/diagram/render-code" {
			http.NotFound(w, r)
			return
		}
		const svg = `<svg viewBox="0 0 120 80"><polygon points="10,70 60,10 110,70"/></svg>`
		_ = json.NewEncoder(w).Encode(diagramRenderFixture(svg, pngData))
	}))
	defer pySrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	t0 := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	libPaperID, draftPaperID := uuid.NewString(), uuid.NewString()
	pageIDByPaper := map[string]string{}
	for _, p := range []struct {
		id, title, kind string
	}{
		{libPaperID, "正式几何卷", "library"},
		{draftPaperID, "草稿几何卷", "draft"},
	} {
		if _, err := h.Pool.Exec(ctx,
			`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
			 VALUES ($1, $2, $3, '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', 'done', $4, $5, $5)`,
			p.id, teacherID, p.title, p.kind, t0,
		); err != nil {
			t.Fatal(err)
		}
		pageKey := "originals/paper/" + p.id + "/page.png"
		if err := store.Put(ctx, pageKey, pngData); err != nil {
			t.Fatal(err)
		}
		dpID := uuid.NewString()
		if _, err := h.Pool.Exec(ctx, `
			INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no,
				width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
			VALUES ($1, 'paper', $2, $2, 1, 0, 1, 120, 80, 0, $3, $3, now())`,
			dpID, p.id, pageKey,
		); err != nil {
			t.Fatal(err)
		}
		pageIDByPaper[p.id] = dpID
	}

	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	cases := []struct {
		name       string
		paperID    string
		viaPaper   bool
		poolStatus string
		ansSource  string
		stem       string
		analysis   string
		wantStatus string
	}{
		{
			name:       "incomplete ai_generated lifts to candidate via paper redraw",
			paperID:    libPaperID,
			viaPaper:   true,
			poolStatus: "incomplete",
			ansSource:  "ai_generated",
			stem:       "已知正方形 ABCD，求面积",
			analysis:   "边长平方",
			wantStatus: "candidate",
		},
		{
			name:       "incomplete teacher clean lifts to candidate pending vector review via pool redraw",
			paperID:    libPaperID,
			viaPaper:   false,
			poolStatus: "incomplete",
			ansSource:  "teacher",
			stem:       "已知正方形 EFGH，求周长",
			analysis:   "四倍边长",
			wantStatus: "candidate",
		},
		{
			name:       "incomplete official clean on draft-only paper stays candidate",
			paperID:    draftPaperID,
			viaPaper:   true,
			poolStatus: "incomplete",
			ansSource:  "official",
			stem:       "草稿卷正方形求对角线",
			analysis:   "勾股定理",
			wantStatus: "candidate",
		},
		{
			name:       "incomplete teacher with conflict warning lifts to candidate only",
			paperID:    libPaperID,
			viaPaper:   false,
			poolStatus: "incomplete",
			ansSource:  "teacher",
			stem:       "已知正方形 MNPQ，求角度",
			analysis:   "推导[答案冲突待核]",
			wantStatus: "candidate",
		},
		{
			name:       "incomplete placeholder stem stays incomplete",
			paperID:    libPaperID,
			viaPaper:   true,
			poolStatus: "incomplete",
			ansSource:  "teacher",
			stem:       "第 1 题",
			analysis:   "正常解析",
			wantStatus: "incomplete",
		},
	}

	for idx, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			qID, pqID := uuid.NewString(), uuid.NewString()
			if _, err := h.Pool.Exec(ctx,
				`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, analysis_latex, answer_source, figure_kind, figure_mode, figure_image_key, usage_count, created_at, updated_at)
				 VALUES ($1, $2, $3, '数学', 'written', 5, $4, $5, $6, 'geometry', 'auto', 'papers/source/figures/crop.png', 1, $7, $7)`,
				qID, teacherID, tc.poolStatus, tc.stem, tc.analysis, tc.ansSource, t0,
			); err != nil {
				t.Fatal(err)
			}
			if _, err := h.Pool.Exec(ctx,
				`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
				 VALUES ($1, $2, $3, $4, $5, $6, 5, $7, $7)`,
				pqID, tc.paperID, qID, teacherID, idx, fmt.Sprintf("%d", idx+1), t0,
			); err != nil {
				t.Fatal(err)
			}
			if _, err := h.Pool.Exec(ctx, `
				INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode,
					origin, verification_status, verification_note, created_at, updated_at)
				VALUES (gen_random_uuid(), $1, 'question_stem_figure', $2, '', '[100,100,900,900]', 'default',
					'ai', 'unverified', '', now(), now())`,
				pageIDByPaper[tc.paperID], pqID,
			); err != nil {
				t.Fatal(err)
			}
			path := "/api/questions/" + qID + "/redraw-figure"
			if tc.viaPaper {
				path = "/api/papers/" + tc.paperID + "/questions/" + pqID + "/redraw-figure"
			}
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"figureKind":"geometry"}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("redraw failed: %d %s", rec.Code, rec.Body.String())
			}
			var respView struct {
				PoolStatus string `json:"poolStatus"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &respView); err != nil {
				t.Fatalf("decode redraw response: %v", err)
			}
			if respView.PoolStatus != tc.wantStatus {
				t.Fatalf("redraw HTTP response poolStatus=%q, want %q (body=%s)", respView.PoolStatus, tc.wantStatus, rec.Body.String())
			}
			var gotStatus string
			if err := h.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, qID).Scan(&gotStatus); err != nil {
				t.Fatal(err)
			}
			if gotStatus != tc.wantStatus {
				t.Fatalf("got pool_status=%q, want %q", gotStatus, tc.wantStatus)
			}
		})
	}
}
