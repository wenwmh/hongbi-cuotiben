package aiengine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/migrate"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

var owner = service.Actor{Tenant: "t", User: "teacher"}

func req() service.Request { return service.Request{RequestID: uuid.NewString()} }
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func count(t *testing.T, e *Engine, sql string, n int) {
	t.Helper()
	var got int
	must(t, e.pool.QueryRow(t.Context(), sql).Scan(&got))
	if got != n {
		t.Fatalf("%s: got %d want %d", sql, got, n)
	}
}

func fixture(t *testing.T, cfg Config) *Engine {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("REQUIRE_PG_TESTS") == "1" {
			t.Fatal("missing TEST_DATABASE_URL")
		}
		t.Skip("TEST_DATABASE_URL is unset")
	}
	admin, err := pgx.Connect(ctx, dsn)
	must(t, err)
	name := "hongbi_vnext_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	id := pgx.Identifier{name}.Sanitize()
	_, err = admin.Exec(ctx, "CREATE DATABASE "+id+" TEMPLATE template0")
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		defer admin.Close(ctx)
		_, err := admin.Exec(ctx, "DROP DATABASE "+id+" WITH (FORCE)")
		must(t, err)
	})
	u, err := url.Parse(dsn)
	must(t, err)
	u.Path = "/" + name
	pool, err := pgxpool.New(ctx, u.String())
	must(t, err)
	t.Cleanup(pool.Close)
	must(t, migrate.RunMigrations(ctx, pool))
	_, err = pool.Exec(ctx, `INSERT INTO tenants(tenant_id,name) VALUES ('t','test');
 INSERT INTO users(tenant_id,user_id,role,display_name) VALUES ('t','teacher','teacher','T'),('t','student','student','S');
 INSERT INTO authorization_scopes VALUES ('t','offline','offline','teacher');
 INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on,is_current)
 VALUES ('t','term','school','quarter','q1','2026-01-01','2026-04-01',true);
 INSERT INTO taxonomy_nodes(tenant_id,node_id,scope_type,scope_id,subject,dimension,code,name)
 VALUES ('t','tag','school','school','math','knowledge_point','tag','node')`)
	must(t, err)
	cfg.ReviewKey = []byte(strings.Repeat("t", 32))
	e, err := Open(ctx, pool, cfg)
	must(t, err)
	return e
}

func picture(n byte) []byte {
	img := image.NewGray(image.Rect(0, 0, 320, 240))
	for i := range img.Pix {
		img.Pix[i] = 255
	}
	for i := range 120 {
		img.SetGray(20+i, 20+i, color.Gray{Y: n})
	}
	data, err := encode(img)
	if err != nil {
		panic(err)
	}
	return data
}

const code = `c = Canvas()
c.circle((0,0),2)
c.point(0,0,"O")`

func client(t *testing.T) *pytools.Client {
	endpoint := os.Getenv("VNEXT_PYTOOLS_URL")
	if endpoint == "" {
		server := httptest.NewServer(http.HandlerFunc(sandbox))
		t.Cleanup(server.Close)
		endpoint = server.URL
		t.Log("using HTTP contract fixture")
	} else {
		t.Log("using live py-tools sandbox")
	}
	c, err := pytools.NewClient(pytools.Config{BaseURL: endpoint})
	must(t, err)
	return c
}

func sandbox(w http.ResponseWriter, r *http.Request) {
	fonts := pytools.GlyphCoverage{ZeroTofu: true, LoadedFonts: []string{"regular"}}
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/v2/diagram/render-code":
		var in pytools.DiagramRenderCodeRequest
		if json.NewDecoder(r.Body).Decode(&in) != nil || in.TenantID != "t" || len(in.JobID) != 64 {
			w.WriteHeader(400)
			return
		}
		svg := `<svg viewBox="0 0 320 240"><circle cx="100" cy="100" r="50"/><text x="100" y="80">O</text></svg>`
		png := picture(24)
		ok := strings.Contains(in.Code, `"O"`) && len(in.ExpectedLabels) == 1 && in.ExpectedLabels[0] == "O" && len(in.ExpectedPanels) == 0
		resp := pytools.DiagramRenderCodeResponse{SVG: svg, SanitizedSHA256: digest([]byte(svg)), PNGBase64: base64.StdEncoding.EncodeToString(png),
			OutputBytes: len(png), Width: 320, Height: 240, Landlock: "enforced_zero_fs", GlyphCoverage: fonts,
			Gate1Receipt: hash(in.TenantID, in.JobID, svg), Gate1: pytools.Gate1Summary{Passed: ok, PolicyVersion: gatePolicy, VisibleGeometryCount: 1}}
		_ = json.NewEncoder(w).Encode(resp)
	case "/v2/pdf/render-svg":
		var in pytools.PDFRenderSVGRequest
		if json.NewDecoder(r.Body).Decode(&in) != nil || !in.RequireReceipt || in.Gate1Receipt != hash(in.TenantID, in.JobID, in.SVG) {
			w.WriteHeader(400)
			return
		}
		_ = json.NewEncoder(w).Encode(pytools.PDFRenderSVGResponse{PDFBase64: base64.StdEncoding.EncodeToString([]byte("%PDF-")),
			PDFBytes: 5, GlyphCoverage: fonts, SanitizedSHA256: digest([]byte(in.SVG))})
	case "/math/verify":
		_ = json.NewEncoder(w).Encode(map[string]bool{"equivalent": true})
	default:
		w.WriteHeader(404)
	}
}

type model func(Turn) Reply

func (model) ID() string                                       { return "test-vision" }
func (f model) Turn(_ context.Context, in Turn) (Reply, error) { return f(in), nil }
func reply(in Turn, v any) Reply {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return Reply{Tool: in.Role, Args: b, Delivered: len(in.Images), Tokens: 10}
}
func pass(in Turn) Reply {
	switch in.Role {
	case draw:
		return reply(in, map[string]string{"code": code})
	case review:
		return reply(in, Rubric{true, true, true, true, true, ""})
	case initial:
		return reply(in, proposal{reading{"B", true, true, 100}, mark{"wrong", 0}})
	case blind:
		return reply(in, reading{"B", true, true, 100})
	case recheck:
		return reply(in, judgment{mark{"correct", 100}, true, true, true, "选项一致"})
	default:
		panic(in.Role)
	}
}

func draft(t *testing.T, e *Engine, name string) PanelTask {
	t.Helper()
	pages, err := e.Ingest(t.Context(), owner, "batch", [][]byte{picture(23)})
	must(t, err)
	plan := Plan{Batch: "batch", Run: "round", Question: service.Question{ID: name, Subject: "math", Type: "geometry", Stem: "圆心O", Answer: "test", Tags: []string{"tag"}},
		Panels: []Panel{{Region: Region{pages[0], [4]int{0, 0, 320, 240}, "geometry"}, Unit: "u", Scope: "stem", Index: 1, Group: "group"}}}
	rev, err := e.Plan(t.Context(), owner, plan)
	must(t, err)
	replay, err := e.Plan(t.Context(), owner, plan)
	must(t, err)
	if replay != rev {
		t.Fatal("unstable plan")
	}
	return PanelTask{Revision: rev, Unit: "u", Run: plan.Run}
}

func exam(t *testing.T, e *Engine, n int, mode string) GradeTask {
	t.Helper()
	ctx := t.Context()
	a := service.Assessment{ID: "exam", Scope: "offline", Term: "term", Category: "homework", Mode: mode, Delivery: "teacher_upload", Binding: "free"}
	for i := range n {
		id := fmt.Sprint(i)
		leaf := service.Leaf{ID: id, Standard: "B"}
		if mode == "points" {
			maxUnits := int32(100)
			leaf.Max = &maxUnits
			leaf.Source = "printed"
		}
		a.Items = append(a.Items, service.Item{ID: id, Stem: "选出正确的一项", Leaves: []service.Leaf{leaf}})
	}
	_, err := e.domain.CreateAssessment(ctx, owner, a)
	must(t, err)
	_, err = e.domain.AddParticipant(ctx, owner, a.ID, service.Participant{Request: req(), ID: "p", Label: "匿名"})
	must(t, err)
	receipt, err := e.domain.Submit(ctx, owner, a.ID, service.Submission{Request: req(), Participant: "p", Pages: [][]byte{picture(11), picture(12)}})
	must(t, err)
	work, err := e.domain.Workspace(ctx, owner, a.ID)
	must(t, err)
	_, err = e.domain.Collect(ctx, owner, a.ID, service.Collection{Request: req(), Revision: work.Revision, State: "sealed"})
	must(t, err)
	var ids []string
	must(t, e.pool.QueryRow(ctx, "SELECT array_agg(page_id ORDER BY logical_order) FROM document_pages WHERE attempt_id=$1", receipt.ID).Scan(&ids))
	return GradeTask{Assessment: a.ID, Attempt: receipt.ID, Run: receipt.RunID, Leaf: "0", StandardRevision: 1, Objective: true,
		Regions: []Region{{ids[0], [4]int{0, 0, 320, 240}, "answer"}, {ids[1], [4]int{0, 0, 320, 240}, "annotated_figure"}}}
}
