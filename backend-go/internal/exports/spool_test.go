package exports

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type errAfterReader struct {
	prefix []byte
	sent   bool
	err    error
}

func (r *errAfterReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		n := copy(p, r.prefix)
		return n, nil
	}
	return 0, r.err
}

func TestStreamSpoolToHTTPAbortsOnLocalReadErrorOrTruncation(t *testing.T) {
	t.Run("local_read_error_panics_abort_handler", func(t *testing.T) {
		defer func() {
			if r := recover(); r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		src := &errAfterReader{prefix: []byte("PK\x03\x04"), err: errors.New("disk I/O error")}
		streamSpoolToHTTP(context.Background(), rec, src, 100, nil)
	})

	t.Run("truncated_eof_panics_abort_handler", func(t *testing.T) {
		defer func() {
			if r := recover(); r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		streamSpoolToHTTP(context.Background(), rec, bytes.NewReader([]byte("short")), 100, nil)
	})

	t.Run("client_cancel_returns_without_panic", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		rec := httptest.NewRecorder()
		streamSpoolToHTTP(ctx, rec, bytes.NewReader([]byte("hello")), 5, nil)
	})

	t.Run("spool_openroot_permissions_orphan_sweep_and_symlink_rejection", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "exports-spool")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		stale := filepath.Join(dir, "export-stale.tmp")
		fresh := filepath.Join(dir, "export-fresh.tmp")
		if err := os.WriteFile(stale, []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fresh, []byte("new"), 0o600); err != nil {
			t.Fatal(err)
		}
		oldTime := time.Now().Add(-2 * time.Hour)
		if err := os.Chtimes(stale, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}

		mgr := newSpoolManager(spoolConfig{
			dir:            dir,
			maxBundleBytes: MaxBundleBytes,
			maxConcurrent:  4,
			maxPerUser:     2,
			maxTotalBytes:  1024 * 1024,
			waitTimeout:    50 * time.Millisecond,
		})
		if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected stale orphan removed on startup, stat err=%v", err)
		}
		if _, err := os.Stat(fresh); err != nil {
			t.Fatalf("expected fresh in-flight file preserved, stat err=%v", err)
		}
		_ = os.Remove(fresh)

		sf, err := mgr.Open(context.Background(), "u1")
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		fullPath := filepath.Join(dir, sf.name)
		fileInfo, err := os.Stat(fullPath)
		if err != nil || fileInfo.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 temp file, err=%v mode=%v", err, fileInfo.Mode().Perm())
		}
		sf.Cleanup()
		if _, err := os.Stat(fullPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected spool file removed after Cleanup, stat err=%v", err)
		}

		// Symlinked SpoolDir MUST be rejected via os.OpenRoot guard.
		targetDir := t.TempDir()
		symSpool := filepath.Join(t.TempDir(), "exports-spool")
		if err := os.Symlink(targetDir, symSpool); err != nil {
			t.Fatal(err)
		}
		symMgr := newSpoolManager(spoolConfig{dir: symSpool, maxConcurrent: 2, waitTimeout: -1})
		if _, err := symMgr.Open(context.Background(), "u1"); !errors.Is(err, storage.ErrSymlinkViolation) {
			t.Fatalf("expected ErrSymlinkViolation on symlinked SpoolDir, got %v", err)
		}
	})

	t.Run("per_user_cap_wait_window_and_spool_write_500_classification", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "exports-spool")
		mgr := newSpoolManager(spoolConfig{
			dir:           dir,
			maxConcurrent: 4,
			maxPerUser:    2,
			maxTotalBytes: 1024 * 1024,
			waitTimeout:   150 * time.Millisecond,
		})
		s1, err := mgr.Open(context.Background(), "stuA")
		if err != nil {
			t.Fatal(err)
		}
		s2, err := mgr.Open(context.Background(), "stuA")
		if err != nil {
			t.Fatal(err)
		}
		// 3rd slot for same user fails fast with 503 while another user still gets slot 3!
		if _, err := mgr.Open(context.Background(), "stuA"); !errors.Is(err, ErrSpoolBudgetExhausted) {
			t.Fatalf("expected per-user cap ErrSpoolBudgetExhausted, got %v", err)
		}
		sB, err := mgr.Open(context.Background(), "teacherB")
		if err != nil {
			t.Fatalf("expected other user to acquire remaining global slot, got %v", err)
		}
		s1.Cleanup()
		s2.Cleanup()
		sB.Cleanup()

		// Brief wait window absorbs transient global saturation.
		tight := newSpoolManager(spoolConfig{dir: dir, maxConcurrent: 1, maxPerUser: 1, waitTimeout: 300 * time.Millisecond})
		hold, err := tight.Open(context.Background(), "u1")
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			time.Sleep(40 * time.Millisecond)
			hold.Cleanup()
		}()
		next, err := tight.Open(context.Background(), "u2")
		if err != nil {
			t.Fatalf("expected wait window to absorb brief burst, got %v", err)
		}
		next.Cleanup()

		// Local spool write error must NOT be misclassified as 502 ErrAssetReadFailed.
		wrapped := wrapAssetReadErr("figures/q1.png", errSpoolWriteFailed)
		if errors.Is(wrapped, ErrAssetReadFailed) {
			t.Fatalf("spool write error misclassified as ErrAssetReadFailed: %v", wrapped)
		}
		if se, ok := IsStatusError(classifyExportStreamError(wrapped)); ok {
			t.Fatalf("expected spool write error to stay unclassified 500, got status %d", se.Status)
		}
	})
}

func TestSVGToPNGRejectsMismatchedOutputPathAndCleansUpOnFailure(t *testing.T) {
	workDir := t.TempDir()
	victimDir := filepath.Join(workDir, "exports-spool")
	if err := os.MkdirAll(victimDir, 0o750); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(victimDir, "do-not-delete.tmp")
	if err := os.WriteFile(victim, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mode string
	var capturedRelKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req pyToolsCropSliceRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		capturedRelKey = req.OutputRelKey
		if mode == "mismatch" {
			_ = json.NewEncoder(w).Encode(pyToolsCropSliceResponse{OutputRelPath: "exports-spool/do-not-delete.tmp"})
			return
		}
		// Write file then return HTTP 500 to simulate timeout/failure after py-tools already wrote file.
		p := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
		_ = os.MkdirAll(filepath.Dir(p), 0o750)
		_ = os.WriteFile(p, []byte("orphan"), 0o600)
		http.Error(w, "internal error", http.StatusInternalServerError)
	}))
	defer srv.Close()

	client, err := pytools.NewClient(pytools.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	tr := NewTranscoder(client, workDir)
	svg := `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`

	mode = "mismatch"
	if _, err := tr.SVGToPNG(context.Background(), svg); err == nil {
		t.Fatalf("expected error on mismatched OutputRelPath")
	}
	if _, err := os.Stat(victim); err != nil {
		t.Fatalf("mismatched OutputRelPath deleted victim file! stat err=%v", err)
	}

	mode = "fail_after_write"
	if _, err := tr.SVGToPNG(context.Background(), svg); err == nil {
		t.Fatalf("expected error on py-tools 500")
	}
	if _, err := os.Stat(filepath.Join(workDir, filepath.FromSlash(capturedRelKey))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected defer cleanup to remove %s after PostJSON error, stat err=%v", capturedRelKey, err)
	}
}
