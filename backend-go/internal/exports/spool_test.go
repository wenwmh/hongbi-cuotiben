package exports

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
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
	// 1. Local spool I/O error after HTTP 200 MUST panic(http.ErrAbortHandler).
	t.Run("local_read_error_panics_abort_handler", func(t *testing.T) {
		defer func() {
			r := recover()
			if r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		src := &errAfterReader{prefix: []byte("PK\x03\x04"), err: errors.New("disk I/O error")}
		streamSpoolToHTTP(context.Background(), rec, src, 100, nil)
	})

	// 2. Local spool premature EOF (< expectedSize) after HTTP 200 MUST panic(http.ErrAbortHandler).
	t.Run("truncated_eof_panics_abort_handler", func(t *testing.T) {
		defer func() {
			r := recover()
			if r != http.ErrAbortHandler {
				t.Fatalf("expected panic(http.ErrAbortHandler), got %v", r)
			}
		}()
		rec := httptest.NewRecorder()
		streamSpoolToHTTP(context.Background(), rec, bytes.NewReader([]byte("short")), 100, nil)
	})

	// 3. Client disconnect (cancelled ctx) returns cleanly without panic.
	t.Run("client_cancel_returns_without_panic", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		rec := httptest.NewRecorder()
		streamSpoolToHTTP(ctx, rec, bytes.NewReader([]byte("hello")), 5, nil)
	})

	// 4. SpoolDir created with 0750 (umask-bounded) and temp file with 0600, cleaned on Cleanup.
	t.Run("spool_dir_and_file_permissions_and_cleanup", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "exports-spool")
		mgr := newSpoolManager(dir, MaxBundleBytes, 2, 1024*1024)
		sf, err := mgr.Open(context.Background())
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		dirInfo, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("stat dir: %v", err)
		}
		if dirInfo.Mode().Perm()&0o007 != 0 {
			t.Fatalf("expected no world permissions on spool dir, got %o", dirInfo.Mode().Perm())
		}
		fileInfo, err := os.Stat(sf.path)
		if err != nil {
			t.Fatalf("stat file: %v", err)
		}
		if fileInfo.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 temp file mode, got %o", fileInfo.Mode().Perm())
		}
		p := sf.path
		sf.Cleanup()
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected spool file removed after Cleanup, stat err=%v", err)
		}
		if _, err := io.ReadAll(bytes.NewReader(nil)); err != nil {
			t.Fatal(err)
		}
	})
}
