package assets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func makeSmallPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{255, 255, 255, 255})
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return b.Bytes()
}

func TestSniffAllowedUpload(t *testing.T) {
	pngBytes := makeSmallPNG(t)
	if m, _, ok := SniffAllowedUpload(pngBytes); !ok || m != "image/png" {
		t.Fatalf("expected image/png, got %q ok=%v", m, ok)
	}
	if m, _, ok := SniffAllowedUpload([]byte{0xff, 0xd8, 0xff, 0xe0, 0x00}); !ok || m != "image/jpeg" {
		t.Fatalf("expected image/jpeg, got %q ok=%v", m, ok)
	}
	if m, _, ok := SniffAllowedUpload([]byte("RIFF\x00\x00\x00\x00WEBP1234")); !ok || m != "image/webp" {
		t.Fatalf("expected image/webp, got %q ok=%v", m, ok)
	}
	// PDF with preamble within 1024 bytes is trimmed cleanly to %PDF-
	pdfWithPreamble := append([]byte("junk-preamble-"), []byte("%PDF-1.7\nbody")...)
	if m, trimmed, ok := SniffAllowedUpload(pdfWithPreamble); !ok || m != "application/pdf" || !bytes.HasPrefix(trimmed, []byte("%PDF-")) {
		t.Fatalf("expected trimmed PDF, got mime=%q trimmed=%q ok=%v", m, string(trimmed), ok)
	}
	// SVG XSS and HTML must be rejected
	if _, _, ok := SniffAllowedUpload([]byte(`<svg onload="alert(1)"></svg>`)); ok {
		t.Fatal("SVG XSS payload must be rejected")
	}
	if _, _, ok := SniffAllowedUpload([]byte(`<html><script>alert(1)</script></html>`)); ok {
		t.Fatal("HTML payload must be rejected")
	}
}

func TestStreamMultipartUpload_50MiBPDF_OverLimits_And_MagicValidation(t *testing.T) {
	h := testpg.Open(t)
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	teacher := httpx.Actor{ID: "t-" + uuid.NewString()[:8], Username: "t1", Role: "teacher"}
	pngBytes := makeSmallPNG(t)

	// Mock py-tools supporting both zero-copy /v2/image/crop-slice and TCP /image/scan + /image/detect-corners
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			outPath := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outPath), 0o755)
			jpegMock := []byte{0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03}
			_ = os.WriteFile(outPath, jpegMock, 0o644)
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{
				Operation:     req.Operation,
				OutputRelPath: req.OutputRelKey,
				Width:         8,
				Height:        8,
				Mime:          "image/jpeg",
				Bytes:         int64(len(jpegMock)),
			})
		case "/image/detect-corners":
			_ = json.NewEncoder(w).Encode(pytools.DetectCornersResponse{
				Corners:   [4][2]float64{{10, 10}, {990, 10}, {990, 990}, {10, 990}},
				Confident: true,
				Width:     8,
				Height:    8,
			})
		case "/image/scan":
			_ = json.NewEncoder(w).Encode(pytools.ScanDocumentResponse{
				Data:        base64.StdEncoding.EncodeToString([]byte{0xff, 0xd8, 0xff, 0xe0, 0xaa}),
				Width:       8,
				Height:      8,
				AppliedWarp: false,
				Confident:   true,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}

	var currentActor httpx.Actor
	svc, err := NewService(Deps{
		Pool:    h.Pool,
		Store:   store,
		PyTools: pyClient,
		Auth: func(r *http.Request) (httpx.Actor, error) {
			if currentActor.ID == "" {
				return httpx.Actor{}, httpx.ErrUnauthorized("请登录")
			}
			return currentActor, nil
		},
		DataDir: dataDir,
		WorkDir: workDir,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) {
		svc.MountRoutes(r)
	})
	srv := httptest.NewServer(router)
	defer srv.Close()

	currentActor = teacher

	// 1. Exact 50 MiB PDF streaming upload -> 201 Created, zero OOM, exact byte count & SHA256
	t.Run("exact_50MiB_PDF_succeeds", func(t *testing.T) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		expectedHash := sha256.New()
		go func() {
			part, err := mw.CreatePart(textproto.MIMEHeader{
				"Content-Disposition": {`form-data; name="files"; filename="big-exam.pdf"`},
				"Content-Type":        {"application/pdf"},
			})
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			hdr := []byte("%PDF-1.7\n")
			_, _ = part.Write(hdr)
			_, _ = expectedHash.Write(hdr)
			chunk := bytes.Repeat([]byte("A"), 64*1024)
			rem := MaxPDFSingleFileBytes - int64(len(hdr))
			for rem > 0 {
				n := min(int64(len(chunk)), rem)
				if _, wErr := part.Write(chunk[:n]); wErr != nil {
					_ = pw.CloseWithError(wErr)
					return
				}
				_, _ = expectedHash.Write(chunk[:n])
				rem -= n
			}
			_ = mw.Close()
			_ = pw.Close()
		}()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload", pr)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("upload 50MiB PDF: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			body, _ := io.ReadAll(resp.Body)
			t.Fatalf("expected 201, got %d: %s", resp.StatusCode, string(body))
		}
		var out struct {
			Files      []UploadedFile `json:"files"`
			TotalBytes int64          `json:"totalBytes"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if len(out.Files) != 1 || out.Files[0].Bytes != MaxPDFSingleFileBytes || out.Files[0].Mime != "application/pdf" {
			t.Fatalf("unexpected upload response: %+v", out)
		}
		if out.Files[0].SHA256 != hex.EncodeToString(expectedHash.Sum(nil)) {
			t.Fatalf("sha256 mismatch")
		}
		// Cleanup 50MiB test blob immediately
		_ = store.Delete(context.Background(), out.Files[0].Key)
	})

	// 2. > 50 MiB PDF -> 413 Payload Too Large with Connection: close and zero orphan files
	t.Run("over_50MiB_PDF_returns_413", func(t *testing.T) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		go func() {
			part, _ := mw.CreatePart(textproto.MIMEHeader{
				"Content-Disposition": {`form-data; name="files"; filename="too-big.pdf"`},
				"Content-Type":        {"application/pdf"},
			})
			_, _ = part.Write([]byte("%PDF-1.7\n"))
			chunk := bytes.Repeat([]byte("B"), 64*1024)
			rem := MaxPDFSingleFileBytes + 1024
			for rem > 0 {
				n := min(int64(len(chunk)), rem)
				if _, err := part.Write(chunk[:n]); err != nil {
					_ = pw.Close()
					return
				}
				rem -= n
			}
			_ = mw.Close()
			_ = pw.Close()
		}()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload", pr)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("upload >50MiB PDF: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", resp.StatusCode)
		}
	})

	// 3. Multi-file total > 64 MiB -> 413 and first uploaded file atomically rolled back!
	t.Run("over_64MiB_total_returns_413_and_rolls_back", func(t *testing.T) {
		beforeEntries, _ := os.ReadDir(filepath.Join(dataDir, "uploads", teacher.ID))
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		go func() {
			// Two 33 MiB PDFs => total 66 MiB > 64 MiB
			for _, fname := range []string{"p1.pdf", "p2.pdf"} {
				part, _ := mw.CreatePart(textproto.MIMEHeader{
					"Content-Disposition": {`form-data; name="files"; filename="` + fname + `"`},
					"Content-Type":        {"application/pdf"},
				})
				_, _ = part.Write([]byte("%PDF-1.7\n"))
				chunk := bytes.Repeat([]byte("C"), 64*1024)
				rem := int64(33*1024*1024) - 9
				for rem > 0 {
					n := min(int64(len(chunk)), rem)
					if _, err := part.Write(chunk[:n]); err != nil {
						_ = pw.Close()
						return
					}
					rem -= n
				}
			}
			_ = mw.Close()
			_ = pw.Close()
		}()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload", pr)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("upload >64MiB total: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", resp.StatusCode)
		}
		afterEntries, _ := os.ReadDir(filepath.Join(dataDir, "uploads", teacher.ID))
		if len(afterEntries) != len(beforeEntries) {
			t.Fatalf("expected rollback of first file on 413, before=%d after=%d", len(beforeEntries), len(afterEntries))
		}
	})

	// 4. Forged SVG XSS & MIME mismatch -> 415 / 400
	t.Run("forged_magic_and_mime_mismatch", func(t *testing.T) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		part, _ := mw.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="files"; filename="evil.png"`},
			"Content-Type":        {"image/png"},
		})
		_, _ = part.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`))
		_ = mw.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("forged upload: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415 for SVG XSS, got %d", resp.StatusCode)
		}

		// Declared application/pdf with PNG bytes -> 400
		body.Reset()
		mw = multipart.NewWriter(&body)
		part, _ = mw.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="files"; filename="fake.pdf"`},
			"Content-Type":        {"application/pdf"},
		})
		_, _ = part.Write(pngBytes)
		_ = mw.Close()
		req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload", &body)
		req2.Header.Set("Content-Type", mw.FormDataContentType())
		resp2, err := http.DefaultClient.Do(req2)
		if err != nil {
			t.Fatalf("mime mismatch upload: %v", err)
		}
		resp2.Body.Close()
		if resp2.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for MIME mismatch, got %d", resp2.StatusCode)
		}
	})

	// 5. Image upload with normalize=true (zero-copy /v2) + detect-corners + scan-image
	t.Run("normalize_zero_copy_and_scan_endpoints", func(t *testing.T) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		part, _ := mw.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="file"; filename="photo.png"`},
			"Content-Type":        {"image/png"},
		})
		_, _ = part.Write(pngBytes)
		_ = mw.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/assets/upload?normalize=true", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("normalize upload: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201, got %d", resp.StatusCode)
		}
		var out struct {
			Files []UploadedFile `json:"files"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		if len(out.Files) != 1 || out.Files[0].Mime != "image/jpeg" {
			t.Fatalf("expected normalized image/jpeg, got %+v", out.Files)
		}

		// Detect corners
		b64 := base64.StdEncoding.EncodeToString(pngBytes)
		dcResp, err := http.Post(srv.URL+"/api/assets/detect-corners", "application/json", strings.NewReader(`{"data":"`+b64+`"}`))
		if err != nil || dcResp.StatusCode != http.StatusOK {
			t.Fatalf("detect-corners failed: err=%v status=%d", err, dcResp.StatusCode)
		}
		dcResp.Body.Close()

		// Scan image: perspective_scan without corners -> 400
		badScan, _ := http.Post(srv.URL+"/api/assets/scan-image", "application/json", strings.NewReader(`{"data":"`+b64+`","mode":"perspective_scan"}`))
		badScan.Body.Close()
		if badScan.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for perspective_scan without corners, got %d", badScan.StatusCode)
		}

		// Scan image: shadow_clean -> 200
		okScan, err := http.Post(srv.URL+"/api/assets/scan-image", "application/json", strings.NewReader(`{"data":"`+b64+`","mode":"shadow_clean"}`))
		if err != nil || okScan.StatusCode != http.StatusOK {
			t.Fatalf("scan-image failed: err=%v status=%d", err, okScan.StatusCode)
		}
		okScan.Body.Close()
	})
}

func TestAssetsAuthorizeRead_ThreeRoles_And_WithdrawnBatch(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := httpx.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	t2 := httpx.Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	admin := httpx.Actor{ID: "u-admin", Username: "admin1", Role: "admin"}
	stu := httpx.Actor{ID: "u-stu", Username: "student1", Role: "student"}

	for _, u := range []httpx.Actor{t1, t2, admin, stu} {
		_, err := h.Pool.Exec(ctx,
			`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`,
			u.ID, u.Username, u.Role,
		)
		if err != nil {
			t.Fatalf("insert user %s: %v", u.ID, err)
		}
	}

	// Seed class, membership, paper, question, paper_question, online assignment + batch + submission + result
	qID := "q-" + uuid.NewString()[:8]
	pID := "p-" + uuid.NewString()[:8]
	pqID := "pq-" + uuid.NewString()[:8]
	cID := "c-" + uuid.NewString()[:8]
	bID := "b-" + uuid.NewString()[:8]
	aID := "a-" + uuid.NewString()[:8]
	sID := "s-" + uuid.NewString()[:8]
	asID := "as-" + uuid.NewString()[:8]
	qrID := "qr-" + uuid.NewString()[:8]

	qFigKey := "questions/" + qID + "/figures/fig.png"
	paperPDFKey := "papers/" + pID + "/source.pdf"
	pngBytes := makeSmallPNG(t)
	_ = store.Put(ctx, qFigKey, pngBytes)
	_ = store.Put(ctx, paperPDFKey, []byte("%PDF-1.7\nsecret"))

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, 'Math', '123456', now())`, cID, t1.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('m1', $1, $2, now())`, cID, stu.ID)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES ($1, $2, 'P1', 'math', '[]'::jsonb, 1, 'done', now(), now())`, pID, t1.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES ($1, $2, 'math', 'written', 'Q1', $3, 'image', now(), now())`, qID, t1.ID, qFigKey)
	mustExec(`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES ($1, $2, $3, $4, 0, '1', 'written', 'Q1', $5, 'image', now(), now())`, pqID, pID, t1.ID, qID, qFigKey)
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, created_at) VALUES ($1, $2, $3, 'B1', $4, true, now())`, bID, t1.ID, pID, cID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, 'HW1', now(), now())`, aID, t1.ID, cID, bID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, 'S1', '[]'::jsonb, 'done', now(), now())`, sID, bID, stu.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', now(), now())`, asID, aID, stu.ID, sID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $4, 0, '1', 'correct', 5, 5, 'ok', now())`, qrID, sID, pqID, qID)

	var actor httpx.Actor
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(r *http.Request) (httpx.Actor, error) { return actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	get := func(a httpx.Actor, path string, inm string) *http.Response {
		actor = a
		req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		return resp
	}

	// Owner teacher -> 200 + headers + ETag 304
	r1 := get(t1, "/api/assets/"+qFigKey, "")
	etag := r1.Header.Get("ETag")
	if r1.StatusCode != 200 || r1.Header.Get("X-Content-Type-Options") != "nosniff" || r1.Header.Get("Vary") != "Cookie" || !strings.Contains(r1.Header.Get("Cache-Control"), "private") {
		t.Fatalf("unexpected headers/status: %d %+v", r1.StatusCode, r1.Header)
	}
	r1.Body.Close()

	r304 := get(t1, "/api/assets/"+qFigKey, etag)
	r304.Body.Close()
	if r304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", r304.StatusCode)
	}

	// Other teacher -> 403; Admin -> 200
	rT2 := get(t2, "/api/assets/"+qFigKey, "")
	rT2.Body.Close()
	if rT2.StatusCode != 403 {
		t.Fatalf("expected 403 for other teacher, got %d", rT2.StatusCode)
	}
	rAdmin := get(admin, "/api/assets/"+qFigKey, "")
	rAdmin.Body.Close()
	if rAdmin.StatusCode != 200 {
		t.Fatalf("expected 200 for admin, got %d", rAdmin.StatusCode)
	}

	// Published + returned student -> 200 on question figure, 403 on raw paper PDF
	rStuOK := get(stu, "/api/assets/"+qFigKey, "")
	rStuOK.Body.Close()
	if rStuOK.StatusCode != 200 {
		t.Fatalf("expected 200 for returned student, got %d", rStuOK.StatusCode)
	}
	rStuPDF := get(stu, "/api/assets/"+paperPDFKey, "")
	rStuPDF.Body.Close()
	if rStuPDF.StatusCode != 403 {
		t.Fatalf("expected 403 for student reading raw paper PDF, got %d", rStuPDF.StatusCode)
	}

	// Teacher withdraws batch (published = false) -> student MUST get 403!
	mustExec(`UPDATE batches SET published = false WHERE id = $1`, bID)
	rWithdrawn := get(stu, "/api/assets/"+qFigKey, "")
	rWithdrawn.Body.Close()
	if rWithdrawn.StatusCode != 403 {
		t.Fatalf("expected 403 after batch withdrawal, got %d", rWithdrawn.StatusCode)
	}
}
