package grading

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	gradingSpoolCopyBuf      = 32 * 1024
	gradingSpoolChunkTimeout = 20 * time.Second
	gradingSpoolMaxTransfer  = 5 * time.Minute
	gradingOrphanSpoolMaxAge = 30 * time.Minute
)

func (s *Service) gradingSpoolDir() string {
	wd := strings.TrimSpace(s.workDir)
	if wd == "" {
		if st, err := os.Lstat("/var/lib/hongbi-work"); err == nil && st.Mode()&os.ModeSymlink == 0 && st.IsDir() {
			wd = "/var/lib/hongbi-work"
		}
	}
	if wd != "" {
		return filepath.Join(wd, "grading-spool")
	}
	return filepath.Join(os.TempDir(), "hongbi-grading-spool")
}

func openGradingSpoolRoot(dir string) (*os.Root, error) {
	if st, err := os.Lstat(dir); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return nil, storage.ErrSymlinkViolation
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if mkErr := os.MkdirAll(dir, 0o750); mkErr != nil {
			return nil, mkErr
		}
		st, stErr := os.Lstat(dir)
		if stErr != nil {
			return nil, stErr
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return nil, storage.ErrSymlinkViolation
		}
	} else {
		return nil, err
	}
	return os.OpenRoot(dir)
}

func sweepGradingSpoolOrphans(root *os.Root, dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-gradingOrphanSpoolMaxAge)
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "hongbi-batch-") {
			continue
		}
		lst, err := root.Lstat(name)
		if err != nil || lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
			continue
		}
		if lst.ModTime().Before(cutoff) {
			_ = root.Remove(name)
		}
	}
}

func (s *Service) createGradingSpoolFile(prefix, suffix string) (*os.File, string, func(), error) {
	dir := s.gradingSpoolDir()
	root, err := openGradingSpoolRoot(dir)
	if err != nil {
		return nil, "", nil, err
	}
	sweepGradingSpoolOrphans(root, dir)
	name := prefix + uuid.NewString() + suffix
	f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_ = root.Close()
		return nil, "", nil, err
	}
	cleaned := false
	cleanup := func() {
		if cleaned {
			return
		}
		cleaned = true
		_ = f.Close()
		_ = root.Remove(name)
		_ = root.Close()
	}
	return f, filepath.Join(dir, name), cleanup, nil
}

func streamGradingSpoolToHTTP(ctx context.Context, w http.ResponseWriter, r io.Reader, expectedSize int64) {
	buf := make([]byte, gradingSpoolCopyBuf)
	rc := http.NewResponseController(w)
	hardDeadline := time.Now().Add(gradingSpoolMaxTransfer)
	var sent int64
	for {
		if ctx.Err() != nil {
			return
		}
		nr, readErr := r.Read(buf)
		if nr > 0 {
			dl := time.Now().Add(gradingSpoolChunkTimeout)
			if dl.After(hardDeadline) {
				dl = hardDeadline
			}
			_ = rc.SetWriteDeadline(dl)
			nw, writeErr := w.Write(buf[:nr])
			sent += int64(nw)
			if writeErr != nil {
				return
			}
			if nw != nr {
				panic(http.ErrAbortHandler)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				if sent != expectedSize {
					panic(http.ErrAbortHandler)
				}
				return
			}
			panic(http.ErrAbortHandler)
		}
	}
}
