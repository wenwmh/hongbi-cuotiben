package extract

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// The redraw fixture already provides an authenticated teacher. Mount the real
// pool PATCH handler against the same database without importing httpx here.
type reviewBridge struct {
	pool.HTTPBridge
	teacher string
}

func (b reviewBridge) RequireTeacher(*http.Request) (pool.Actor, error) {
	return pool.Actor{ID: b.teacher, Role: "teacher"}, nil
}

func (reviewBridge) DecodeStrictJSON(_ http.ResponseWriter, r *http.Request, _ int64, dst any) error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	return dec.Decode(dst)
}

func (reviewBridge) WriteJSON(w http.ResponseWriter, status int, body any) {
	assets.WriteJSON(w, status, body)
}

func (reviewBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func checkReviewedRedraw(t *testing.T, svc *Service, owner, qid, slot string, png []byte) {
	t.Helper()
	ctx := t.Context()
	bank, err := pool.NewService(pool.Deps{Pool: svc.pool, Box: svc.box, Store: svc.store, Bridge: reviewBridge{teacher: owner}})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) {
		bank.MountRoutes(api)
		svc.MountRoutes(api)
	})
	call := func(method, path, body string) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s returned %d: %s", method, path, rec.Code, rec.Body)
		}
	}
	path := "/api/questions/" + qid
	call(http.MethodPatch, path, `{"editMode":"errata","vectorReviewed":true}`)
	var ready bool
	err = svc.pool.QueryRow(ctx, `SELECT reviewed_svg_hash=md5(figure_svg) AND EXISTS (
 SELECT FROM spatial_regions WHERE target_id=$2 AND target_type='question_stem_figure')
 FROM questions WHERE id=$1`, qid, slot).Scan(&ready)
	if err != nil || !ready {
		t.Fatalf("approval dropped original reference: %v", err)
	}
	// The private file does not exist yet, so only a retained region can succeed.
	call(http.MethodPost, path+"/redraw-figure", "{}")
	if err := svc.store.Put(ctx, "papers/source/figures/crop.png", png); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.pool.Exec(ctx, `DELETE FROM spatial_regions WHERE target_id=$1`, slot); err != nil {
		t.Fatal(err)
	}
	call(http.MethodPost, path+"/redraw-figure", "{}")
}
