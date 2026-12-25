package grading

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type gradingErrReader struct {
	prefix []byte
	sent   bool
	err    error
}

func (r *gradingErrReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		return copy(p, r.prefix), nil
	}
	return 0, r.err
}

func TestGradingSpoolUsesWorkDirSweepsOrphansRejectsSymlinkAndAbortsOnReadErr(t *testing.T) {
	workDir := t.TempDir()
	spoolDir := filepath.Join(workDir, "grading-spool")
	if err := os.MkdirAll(spoolDir, 0o750); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(spoolDir, "hongbi-batch-zip-stale.zip")
	fresh := filepath.Join(spoolDir, "hongbi-batch-zip-fresh.zip")
	if err := os.WriteFile(stale, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fresh, []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(stale, old, old); err != nil {
		t.Fatal(err)
	}

	svc := &Service{workDir: workDir}
	f, path, cleanup, err := svc.createGradingSpoolFile("hongbi-batch-zip-", ".zip")
	if err != nil {
		t.Fatalf("createGradingSpoolFile: %v", err)
	}
	if filepath.Dir(path) != spoolDir {
		t.Fatalf("expected spool file inside %s, got %s", spoolDir, path)
	}
	if st, err := f.Stat(); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 file mode, err=%v mode=%v", err, st.Mode().Perm())
	}
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale orphan swept, stat err=%v", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("expected fresh file preserved, stat err=%v", err)
	}
	cleanup()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected cleanup to remove spool file, stat err=%v", err)
	}

	// Symlinked grading-spool must be rejected.
	symWork := t.TempDir()
	if err := os.Symlink(t.TempDir(), filepath.Join(symWork, "grading-spool")); err != nil {
		t.Fatal(err)
	}
	symSvc := &Service{workDir: symWork}
	if _, _, _, err := symSvc.createGradingSpoolFile("hongbi-batch-zip-", ".zip"); !errors.Is(err, storage.ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation on symlinked grading-spool, got %v", err)
	}

	// Post-200 local read error and truncation MUST panic(http.ErrAbortHandler).
	t.Run("local_read_error", func(t *testing.T) {
		defer func() {
			if r := recover(); r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		streamGradingSpoolToHTTP(context.Background(), rec, &gradingErrReader{prefix: []byte("PK"), err: errors.New("io fail")}, 100)
	})
	t.Run("truncated_eof", func(t *testing.T) {
		defer func() {
			if r := recover(); r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		streamGradingSpoolToHTTP(context.Background(), rec, bytes.NewReader([]byte("PK")), 100)
	})
}
