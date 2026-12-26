package classroom_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	testOrigin = "https://hongbi.example.edu"
	testEncKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

var (
	tinyPNG, _ = base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	tinyJPG, _ = base64.StdEncoding.DecodeString("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=")
	tinyWebP   = append([]byte("RIFF\x1a\x00\x00\x00WEBP"), make([]byte, 22)...)
	tinyPDF    = []byte("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n")
	mockOutPDF = []byte("%PDF-1.4\n%annotated-mock\n%%EOF\n")
	mockMrgPDF = []byte("%PDF-1.4\n%merged-mock\n%%EOF\n")
)

type recordedAnnotateCall struct {
	Mime   string
	Header string
	Marks  []struct {
		Page int    `json:"page"`
		Text string `json:"text"`
	}
}

type classroomFixture struct {
	t          *testing.T
	pg         *testpg.Harness
	box        *crypto.SecretBox
	store      *storage.LocalFS
	storeDir   string
	srv        *httpx.Server
	mu         sync.Mutex
	clockNow   time.Time
	annotates  []recordedAnnotateCall
	merges     int
	onAnnotate func()
}

func newClassroomFixture(t *testing.T, useUDS bool) *classroomFixture {
	t.Helper()
	return classroomFixtureAt(t, useUDS, t.TempDir(), "")
}

func classroomFixtureAt(t *testing.T, useUDS bool, storeDir, pyURL string) *classroomFixture {
	t.Helper()
	pg := testpg.Open(t)
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}

	f := &classroomFixture{t: t, pg: pg, box: box, store: store, storeDir: storeDir}
	pyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pdf/info":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"page_count":1}`))
		case "/pdf/annotate":
			_ = r.ParseMultipartForm(16 << 20)
			var call recordedAnnotateCall
			call.Mime = r.FormValue("mime")
			call.Header = r.FormValue("header")
			_ = json.Unmarshal([]byte(r.FormValue("annotations")), &call.Marks)
			f.mu.Lock()
			f.annotates = append(f.annotates, call)
			hook := f.onAnnotate
			f.mu.Unlock()
			if hook != nil {
				hook()
			}
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write(mockOutPDF)
		case "/pdf/merge":
			f.mu.Lock()
			f.merges++
			f.mu.Unlock()
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write(mockMrgPDF)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	var pyUDS string
	if useUDS {
		// Use short /tmp path so Unix socket path stays under 108 bytes on Linux.
		sockDir, sErr := os.MkdirTemp("", "hb-py-*")
		if sErr != nil {
			t.Fatalf("MkdirTemp: %v", sErr)
		}
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "py.sock")
		ln, lErr := net.Listen("unix", sockPath)
		if lErr != nil {
			t.Fatalf("listen unix: %v", lErr)
		}
		hs := &http.Server{Handler: pyHandler}
		go func() { _ = hs.Serve(ln) }()
		t.Cleanup(func() { _ = hs.Close() })
		pyUDS = "unix://" + sockPath
	} else if pyURL == "" {
		ts := httptest.NewServer(pyHandler)
		t.Cleanup(ts.Close)
		pyURL = ts.URL
	}

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pyURL, UDSPath: pyUDS})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	t.Cleanup(pyClient.Close)

	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &config.Config{
			PublicOrigin:      testOrigin,
			CookieSecure:      true,
			AllowRegistration: true,
			Brand:             config.DefaultBrandConfig,
			StorageDriver:     "local",
			LocalStorageDir:   storeDir,
			WorkDir:           storeDir,
			PyToolsURL:        pyURL,
			PyToolsUDS:        pyUDS,
			Port:              8083,
		},
		Pool:    pg.Pool,
		Box:     box,
		Storage: store,
		PyTools: pyClient,
		NowFunc: f.now,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		httpx.CloseM2CHubs(srv)
		httpx.CloseM3BHubs(srv)
	})
	f.srv = srv
	return f
}

func (f *classroomFixture) now() time.Time {
	f.mu.Lock()
	c := f.clockNow
	f.mu.Unlock()
	if !c.IsZero() {
		return c.UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func (f *classroomFixture) setClock(ts time.Time) {
	f.mu.Lock()
	f.clockNow = ts
	f.mu.Unlock()
}

func (f *classroomFixture) mustExec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pg.Pool.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("mustExec(%q): %v", sql, err)
	}
}

func (f *classroomFixture) seedUser(id, username, role, password string, disabled bool) {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, $5, '{}'::jsonb, $6)`,
		id, username, role, hash, disabled, time.Now().UTC(),
	)
	if err != nil {
		f.t.Fatalf("seedUser %s: %v", username, err)
	}
}

func (f *classroomFixture) loginAs(username, password string) *http.Cookie {
	f.t.Helper()
	rec := f.doJSON(http.MethodPost, "/api/auth/login", map[string]any{
		"username": username, "password": password,
	}, nil, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("loginAs %s failed: %d %s", username, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatalf("no session cookie for %s", username)
	return nil
}

func (f *classroomFixture) doJSON(method, path string, body any, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	f.t.Helper()
	var bodyReader io.Reader
	hasBody := body != nil
	if hasBody {
		raw, err := json.Marshal(body)
		if err != nil {
			f.t.Fatalf("marshal body: %v", err)
		}
		bodyReader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, bodyReader)
	if hasBody {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("Origin", testOrigin)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	return rec
}

type multipartFileSpec struct {
	Field    string
	Filename string
	Mime     string
	Data     []byte
}

func (f *classroomFixture) doMultipart(path string, meta any, files []multipartFileSpec, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if meta != nil {
		raw, _ := json.Marshal(meta)
		_ = mw.WriteField("metadata", string(raw))
	}
	for _, fs := range files {
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", `form-data; name="`+fs.Field+`"; filename="`+fs.Filename+`"`)
		h.Set("Content-Type", fs.Mime)
		pw, err := mw.CreatePart(h)
		if err != nil {
			f.t.Fatalf("CreatePart: %v", err)
		}
		_, _ = pw.Write(fs.Data)
	}
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", testOrigin)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	return rec
}

func decodeRec[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode JSON (status %d, body %q): %v", rec.Code, rec.Body.String(), err)
	}
	return out
}

func (f *classroomFixture) lastAnnotateMarks() []recordedAnnotateCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedAnnotateCall(nil), f.annotates...)
}

func newRawJSONReq(method, path, raw string, cookie *http.Cookie) *http.Request {
	req := httptest.NewRequest(method, path, strings.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("Origin", testOrigin)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	return req
}

func serveReq(f *classroomFixture, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	return rec
}

func doRawMetaMultipart(t *testing.T, f *classroomFixture, path, rawMeta string, cookie *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("metadata", rawMeta)
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="attachments"; filename="a.png"`)
	h.Set("Content-Type", "image/png")
	pw, _ := mw.CreatePart(h)
	_, _ = pw.Write(tinyPNG)
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", testOrigin)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	return serveReq(f, req)
}
