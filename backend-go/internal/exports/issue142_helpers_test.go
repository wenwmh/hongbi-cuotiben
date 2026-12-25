package exports_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

type staticAuth struct {
	actor exports.Actor
}

func (a staticAuth) Authenticate(_ *http.Request) (exports.Actor, error) {
	return a.actor, nil
}

type faultAssetStore struct {
	base   exports.AssetStore
	mu     sync.Mutex
	opens  map[string]int
	onStat func(ctx context.Context, key string) error
	onOpen func(ctx context.Context, key string, callNum int) error
}

func newFaultAssetStore(base exports.AssetStore, onOpen func(ctx context.Context, key string, callNum int) error) *faultAssetStore {
	return &faultAssetStore{
		base:   base,
		opens:  make(map[string]int),
		onOpen: onOpen,
	}
}

func (s *faultAssetStore) StatAndSniff(ctx context.Context, key string, maxBytes int64) (exports.AssetInfo, error) {
	if s.onStat != nil {
		if err := s.onStat(ctx, key); err != nil {
			return exports.AssetInfo{}, err
		}
	}
	return s.base.StatAndSniff(ctx, key, maxBytes)
}

func (s *faultAssetStore) OpenStream(ctx context.Context, key string, maxBytes int64) (io.ReadCloser, int64, error) {
	s.mu.Lock()
	s.opens[key]++
	n := s.opens[key]
	s.mu.Unlock()
	if s.onOpen != nil {
		if err := s.onOpen(ctx, key, n); err != nil {
			return nil, 0, err
		}
	}
	return s.base.OpenStream(ctx, key, maxBytes)
}

type stubTranscoder struct {
	rasterFn func(ctx context.Context, data []byte, srcMIME string) ([]byte, error)
	svgFn    func(ctx context.Context, cleanSVG string) ([]byte, error)
	canSVG   bool
}

func (s stubTranscoder) RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error) {
	return s.rasterFn(ctx, data, srcMIME)
}

func (s stubTranscoder) SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error) {
	if s.svgFn != nil {
		return s.svgFn(ctx, cleanSVG)
	}
	return nil, errors.New("svg transcode not implemented in stub")
}

func (s stubTranscoder) CanRasterizeSVG() bool { return s.canSVG }

type discardResponseWriter struct {
	header  http.Header
	code    int
	written int64
}

func newDiscardResponseWriter() *discardResponseWriter {
	return &discardResponseWriter{header: make(http.Header)}
}

func (d *discardResponseWriter) Header() http.Header        { return d.header }
func (d *discardResponseWriter) WriteHeader(statusCode int) { d.code = statusCode }
func (d *discardResponseWriter) Write(p []byte) (int, error) {
	d.written += int64(len(p))
	return len(p), nil
}

func assertSpoolDirEmpty(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		t.Fatalf("read spool dir %s: %v", dir, err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected 0 leftover spool files in %s, found %v", dir, names)
	}
}

func assertJSONError(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int) {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("expected HTTP %d, got %d body=%s", wantStatus, rec.Code, rec.Body.String())
	}
	var payload map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || payload["error"] == "" {
		t.Fatalf("expected structured JSON error body, got %q (err=%v)", rec.Body.String(), err)
	}
}

func mountTestExportsRouter(t *testing.T, pg *testpg.Harness, deps exports.Deps) http.Handler {
	t.Helper()
	deps.Pool = pg.Pool
	if deps.NowFunc == nil {
		deps.NowFunc = func() time.Time { return time.Date(2026, 4, 21, 12, 0, 0, 0, time.UTC) }
	}
	r := chi.NewRouter()
	r.Route("/api", func(api chi.Router) {
		exports.MountRoutes(api, deps)
	})
	return r
}

func doReqWithCtx(ctx context.Context, h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	var rdr io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "/api"+path, rdr).WithContext(ctx)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func makeNoisyPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	var state uint32 = 0x12345678
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			state ^= state << 13
			state ^= state >> 17
			state ^= state << 5
			img.SetRGBA(x, y, color.RGBA{byte(state), byte(state >> 8), byte(state >> 16), 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeNoisyWebP(t *testing.T, w, h int) []byte {
	t.Helper()
	pngData := makeNoisyPNG(t, w, h)
	magickPath, err := exec.LookPath("magick")
	if err != nil {
		t.Fatalf("magick is required to generate noisy WebP fixture: %v", err)
	}
	cmd := exec.Command(magickPath, "png:-", "-quality", "40", "webp:-")
	cmd.Stdin = bytes.NewReader(pngData)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("magick noisy png->webp failed: %v", err)
	}
	return out
}

func seedThreeStudentBatch(t *testing.T, f *exportFixture, prefix string) string {
	t.Helper()
	now := time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)
	tid := prefix + "_t"
	f.seedUser(tid, prefix+"_teacher", "teacher", "Passw0rd!23")

	f.putAsset(prefix+"/s1.png", makePNGBytes(t, 16, 16, color.RGBA{200, 30, 30, 255}))
	f.putAsset(prefix+"/s2.png", makePNGBytes(t, 16, 16, color.RGBA{30, 200, 30, 255}))
	f.putAsset(prefix+"/s3.png", makePNGBytes(t, 16, 16, color.RGBA{30, 30, 200, 255}))

	batchID := prefix + "_b"
	f.mustExec(`INSERT INTO batches (id, owner_id, title, published, show_answers, created_at) VALUES ($1, $2, '高二三班错题批改', true, true, $3)`, batchID, tid, now)
	students := []struct{ id, label, qid, key string }{
		{prefix + "_sub1", "张三", prefix + "_q1", prefix + "/s1.png"},
		{prefix + "_sub2", "李四", prefix + "_q2", prefix + "/s2.png"},
		{prefix + "_sub3", "王五", prefix + "_q3", prefix + "/s3.png"},
	}
	for i, s := range students {
		f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, answer_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
			VALUES ($1, $2, 'verified', 'written', 10, $3, '参考答案', 'illustration', $4, 'image', $5, $5)`,
			s.qid, tid, "学生"+s.label+"错题题干", s.key, now)
		f.mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
			VALUES ($1, $2, $3, '[]'::jsonb, 1, 'done', 5, 10, $4, $4)`,
			s.id, batchID, s.label, now.Add(time.Duration(i)*time.Second))
		f.mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at)
			VALUES ($1, $2, $3, 0, '1', 1, 'wrong', 0, 10, 'ok', '错解', $4)`,
			prefix+"_qr"+string(rune('1'+i)), s.id, s.qid, now)
	}
	return batchID
}

func seedBulkPaper(t *testing.T, f *exportFixture, ownerID, paperID, title, keyPrefix, ext string, count int, payload []byte, mutateTail bool) {
	t.Helper()
	now := time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)
	buf := make([]byte, len(payload))
	copy(buf, payload)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ($1, $2, $3, '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $4, $4)`, paperID, ownerID, title, now)
	for i := 0; i < count; i++ {
		key := fmt.Sprintf("%s_%02d%s", keyPrefix, i, ext)
		if mutateTail && len(buf) > 0 {
			buf[len(buf)-1] = byte(i)
		}
		f.putAsset(key, buf)
		qid := fmt.Sprintf("q_%s_%02d", paperID, i)
		piid := fmt.Sprintf("pi_%s_%02d", paperID, i)
		f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
			VALUES ($1, $2, 'verified', 'written', 5, '批量配图题', 'illustration', $3, 'image', $4, $4)`, qid, ownerID, key, now)
		f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, 5, $7, $7)`, piid, paperID, qid, ownerID, i, strconv.Itoa(i+1), now)
	}
}
