package assets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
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
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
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

// makeFakeHeaderPNG builds a tiny valid PNG header claiming (w, h) to test DecodeImageBounded without allocating RAM.
func makeFakeHeaderPNG(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], w)
	binary.BigEndian.PutUint32(ihdr[4:8], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], 13)
	buf.Write(lenBuf[:])
	chunk := append([]byte("IHDR"), ihdr...)
	buf.Write(chunk)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc32.ChecksumIEEE(chunk))
	buf.Write(crcBuf[:])
	return buf.Bytes()
}

func TestSniffAllowedUploadAndPixelBombGuard(t *testing.T) {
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
	pdfWithPreamble := append([]byte("junk-preamble-"), []byte("%PDF-1.7\nbody")...)
	if m, trimmed, ok := SniffAllowedUpload(pdfWithPreamble); !ok || m != "application/pdf" || !bytes.HasPrefix(trimmed, []byte("%PDF-")) {
		t.Fatalf("expected trimmed PDF, got mime=%q ok=%v", m, ok)
	}
	if _, _, ok := SniffAllowedUpload([]byte(`<svg onload="alert(1)"></svg>`)); ok {
		t.Fatal("SVG XSS payload must be rejected")
	}
	if _, _, ok := SniffAllowedUpload([]byte(`<html><script>alert(1)</script></html>`)); ok {
		t.Fatal("HTML payload must be rejected")
	}

	// Pixel bomb guard (R1 P0-4): 20000x20000 PNG must be rejected before full decode.
	bomb := makeFakeHeaderPNG(20000, 20000)
	if _, err := DecodeImageBounded(bomb, MaxDecodeImageDim, MaxDecodeImagePixels); err == nil {
		t.Fatal("expected 20000x20000 pixel bomb to be rejected")
	}
	bombPixels := makeFakeHeaderPNG(8000, 8000) // 64MP > 32MP
	if _, err := DecodeImageBounded(bombPixels, MaxDecodeImageDim, MaxDecodeImagePixels); err == nil {
		t.Fatal("expected 64MP image to exceed 32MP budget")
	}
}

func TestWorkDirSandboxAndConcurrencyLimiter(t *testing.T) {
	workDir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outside, []byte("secret"), 0o600)
	_ = os.MkdirAll(filepath.Join(workDir, "norm"), 0o750)
	_ = os.Symlink(outside, filepath.Join(workDir, "norm", "link.jpg"))

	// Symlink escape and path mismatch MUST be rejected (R1 P1-1).
	if _, err := ReadWorkFileLimited(workDir, "norm/link.jpg", "norm/link.jpg", true, 1024); err == nil {
		t.Fatal("expected symlink inside workDir to be rejected by os.OpenRoot")
	}
	if _, err := ReadWorkFileLimited(workDir, "norm/a.jpg", "norm/b.jpg", true, 1024); err == nil {
		t.Fatal("expected mismatched respRel to be rejected")
	}
	if _, err := ReadWorkFileLimited(workDir, "render/req1", "render/req2/p1.jpg", false, 1024); err == nil {
		t.Fatal("expected sibling dir escape to be rejected")
	}

	// Per-user concurrency cap (3 slots) & 503 queue full (R1 P1-5, R2 P2-3).
	lim := NewUploadConcurrencyLimiter(4, 1, 200*time.Millisecond)
	var rels []func()
	for i := 0; i < 3; i++ {
		rel, err := lim.Acquire(context.Background(), "u1")
		if err != nil {
			t.Fatalf("u1 slot %d failed: %v", i, err)
		}
		rels = append(rels, rel)
	}
	if _, err := lim.Acquire(context.Background(), "u1"); err == nil {
		t.Fatal("expected 4th concurrent upload by same user to be rejected with 429")
	} else if se, ok := IsStatusError(err); !ok || se.Status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 per-user limit, got %v", err)
	}
	// Another user u2 can still take the 4th global slot.
	relU2, err := lim.Acquire(context.Background(), "u2")
	if err != nil {
		t.Fatalf("u2 should take 4th global slot: %v", err)
	}
	rels = append(rels, relU2)

	// Queue slot 1 taken by u3, then u4 hits full queue -> 503 Service Unavailable!
	u3Ctx, cancelU3 := context.WithCancel(context.Background())
	defer cancelU3()
	u3Done := make(chan struct{})
	go func() {
		_, _ = lim.Acquire(u3Ctx, "u3")
		close(u3Done)
	}()
	time.Sleep(25 * time.Millisecond)
	if _, err := lim.Acquire(context.Background(), "u4"); err == nil {
		t.Fatal("expected queue full error")
	} else if se, ok := IsStatusError(err); !ok || se.Status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on full upload queue, got %v", err)
	}
	cancelU3()
	<-u3Done
	for _, r := range rels {
		r()
	}
}

func TestStreamMultipartUpload_50MiBPDF_OverLimits_And_Normalize(t *testing.T) {
	h := testpg.Open(t)
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	teacher := Actor{ID: "t-" + uuid.NewString()[:8], Username: "t1", Role: "teacher"}
	pngBytes := makeSmallPNG(t)
	jpegMock := []byte{0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03}

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			outPath := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outPath), 0o755)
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

	svc, err := NewService(Deps{
		Pool:    h.Pool,
		Store:   store,
		PyTools: pyClient,
		Auth:    func(r *http.Request) (Actor, error) { return teacher, nil },
		DataDir: dataDir,
		WorkDir: workDir,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	// 1. Exact 50 MiB PDF streaming upload -> 201 Created, exact byte count & SHA256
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
			Files []UploadedFile `json:"files"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		if len(out.Files) != 1 || out.Files[0].Bytes != MaxPDFSingleFileBytes || out.Files[0].SHA256 != hex.EncodeToString(expectedHash.Sum(nil)) {
			t.Fatalf("unexpected 50MiB response: %+v", out)
		}
		_ = store.Delete(context.Background(), out.Files[0].Key)
	})

	// 2. Declared Content-Length > 66 MiB fast-rejects with 413 without reading body (R1 P1-5)
	t.Run("content_length_fast_reject_413", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/assets/upload", strings.NewReader(""))
		req.Header.Set("Content-Type", "multipart/form-data; boundary=abc")
		req.ContentLength = MaxTotalUploadBytes + multipartFramingOverhead + 1
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusRequestEntityTooLarge || rec.Header().Get("Connection") != "close" {
			t.Fatalf("expected 413 Connection: close, got %d hdr=%v", rec.Code, rec.Header())
		}
	})

	// 3. Multi-file total > 64 MiB -> 413 and atomic rollback
	t.Run("over_64MiB_total_rolls_back", func(t *testing.T) {
		beforeEntries, _ := os.ReadDir(filepath.Join(dataDir, "uploads", teacher.ID))
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		go func() {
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
			t.Fatalf("upload >64MiB: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", resp.StatusCode)
		}
		afterEntries, _ := os.ReadDir(filepath.Join(dataDir, "uploads", teacher.ID))
		if len(afterEntries) != len(beforeEntries) {
			t.Fatalf("expected rollback of first file, before=%d after=%d", len(beforeEntries), len(afterEntries))
		}
	})

	// 4. normalize=true updates to .jpg key + real SHA256 + deletes old .png + cleans workDir (R1 P2-1, R2 P2-3)
	t.Run("normalize_updates_jpg_key_and_sha256_and_strict_corners", func(t *testing.T) {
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
		wantSum := sha256.Sum256(jpegMock)
		if len(out.Files) != 1 || out.Files[0].Mime != "image/jpeg" || !strings.HasSuffix(out.Files[0].Key, ".jpg") || out.Files[0].SHA256 != hex.EncodeToString(wantSum[:]) {
			t.Fatalf("expected normalized .jpg key and updated sha256, got %+v", out.Files)
		}
		// WorkDir norm/ must have zero leftover files.
		leftovers, _ := os.ReadDir(filepath.Join(workDir, "norm"))
		if len(leftovers) != 0 {
			t.Fatalf("expected workDir/norm cleaned up, got %d entries", len(leftovers))
		}

		// StrictCorners rejects 2-point array (R2 P2-3) and accepts corners:null in shadow_clean.
		b64 := base64.StdEncoding.EncodeToString(pngBytes)
		badCorners, _ := http.Post(srv.URL+"/api/assets/scan-image", "application/json",
			strings.NewReader(`{"data":"`+b64+`","mode":"perspective_scan","corners":[[10,10],[990,990]]}`))
		badCorners.Body.Close()
		if badCorners.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for 2-element corners tuple, got %d", badCorners.StatusCode)
		}
		nullCorners, _ := http.Post(srv.URL+"/api/assets/scan-image", "application/json",
			strings.NewReader(`{"data":"`+b64+`","mode":"shadow_clean","corners":null}`))
		nullCorners.Body.Close()
		if nullCorners.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for shadow_clean with corners:null, got %d", nullCorners.StatusCode)
		}
	})
}
