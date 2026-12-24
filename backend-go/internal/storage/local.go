package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

const DefaultMaxBytes int64 = 80 * 1024 * 1024

var (
	ErrInvalidKey       = errors.New("invalid storage key")
	ErrNotFound         = errors.New("storage object not found")
	ErrByteBudget       = errors.New("asset byte budget exceeded")
	ErrSymlinkViolation = errors.New("invalid asset symlink or directory")

	segmentRe = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$`)
)

// Store defines the object storage contract shared by local filesystem and S3 backends.
type Store interface {
	Put(ctx context.Context, key string, data []byte) error
	PutStream(ctx context.Context, key string, r io.Reader, maxBytes int64) error
	Get(ctx context.Context, key string, maxBytes int64) ([]byte, error)
	Delete(ctx context.Context, key string) error
}

// StreamReader is optionally implemented by storage backends that can stream objects
// directly from disk without buffering large payloads (up to 50 MiB PDFs) in Go heap memory.
type StreamReader interface {
	OpenRead(ctx context.Context, key string, maxBytes int64) (io.ReadSeekCloser, int64, error)
}

// ValidateKey strictly mirrors packages/grading-core/src/storage.ts assetKey().
func ValidateKey(key string) error {
	if key == "" || len(key) > 480 {
		return ErrInvalidKey
	}
	if strings.ContainsRune(key, '\\') || strings.ContainsRune(key, '\x00') {
		return ErrInvalidKey
	}
	parts := strings.Split(key, "/")
	for _, seg := range parts {
		if !segmentRe.MatchString(seg) {
			return ErrInvalidKey
		}
	}
	return nil
}

// LocalFS provides atomic, traversal-proof storage backed by Go 1.24 os.OpenRoot.
type LocalFS struct {
	root string
}

// NewLocalFS constructs a LocalFS rooted at dir.
func NewLocalFS(dir string) (*LocalFS, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("storage root directory is required")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("resolve storage root: %w", err)
	}
	return &LocalFS{root: abs}, nil
}

func (s *LocalFS) openRoot(create bool) (*os.Root, error) {
	if create {
		if err := os.MkdirAll(s.root, 0o700); err != nil {
			return nil, fmt.Errorf("mkdir storage root: %w", err)
		}
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("open storage root: %w", err)
	}
	return root, nil
}

// openParentDirRoot steps segment-by-segment using os.Root (kernel openat2 beneath root),
// rejecting any symlink or non-directory component before returning the pinned leaf directory root.
func openParentDirRoot(root *os.Root, parts []string, createDirs bool) (leaf *os.Root, ownLeaf bool, base string, err error) {
	cur := root
	owned := false
	for _, seg := range parts[:len(parts)-1] {
		if createDirs {
			if mkErr := cur.Mkdir(seg, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				if owned {
					_ = cur.Close()
				}
				return nil, false, "", classifyRootErr(mkErr)
			}
		}
		st, statErr := cur.Lstat(seg)
		if statErr != nil {
			if owned {
				_ = cur.Close()
			}
			if errors.Is(statErr, os.ErrNotExist) {
				return nil, false, "", ErrNotFound
			}
			return nil, false, "", classifyRootErr(statErr)
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			if owned {
				_ = cur.Close()
			}
			return nil, false, "", ErrSymlinkViolation
		}
		next, openErr := cur.OpenRoot(seg)
		if owned {
			_ = cur.Close()
		}
		if openErr != nil {
			if errors.Is(openErr, os.ErrNotExist) {
				return nil, false, "", ErrNotFound
			}
			return nil, false, "", classifyRootErr(openErr)
		}
		cur = next
		owned = true
	}
	return cur, owned, parts[len(parts)-1], nil
}

func classifyRootErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	msg := err.Error()
	if strings.Contains(msg, "escapes from parent") || strings.Contains(msg, "too many links") {
		return ErrSymlinkViolation
	}
	return err
}

// Put writes data atomically via a sibling temp file inside os.Root + rename.
func (s *LocalFS) Put(ctx context.Context, key string, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}
	return s.atomicWriteRoot(key, func(f *os.File) error {
		_, err := f.Write(data)
		return err
	})
}

// PutStream streams r atomically to key while enforcing maxBytes (defaults to DefaultMaxBytes).
func (s *LocalFS) PutStream(ctx context.Context, key string, r io.Reader, maxBytes int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	return s.atomicWriteRoot(key, func(f *os.File) error {
		n, err := io.Copy(f, io.LimitReader(&ctxReader{ctx: ctx, r: r}, maxBytes+1))
		if err != nil {
			return err
		}
		if n > maxBytes {
			return ErrByteBudget
		}
		return nil
	})
}

// OpenRead opens key as a read-only seekable file handle via os.OpenRoot while verifying
// regular-file, symlink safety, and maxBytes without reading the entire payload into heap memory.
func (s *LocalFS) OpenRead(ctx context.Context, key string, maxBytes int64) (io.ReadSeekCloser, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if err := ValidateKey(key); err != nil {
		return nil, 0, err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}

	root, err := s.openRoot(false)
	if err != nil {
		return nil, 0, err
	}
	defer root.Close()

	parts := strings.Split(key, "/")
	dirRoot, ownLeaf, base, err := openParentDirRoot(root, parts, false)
	if err != nil {
		return nil, 0, err
	}
	if ownLeaf {
		defer dirRoot.Close()
	}

	lst, err := dirRoot.Lstat(base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, ErrNotFound
		}
		return nil, 0, classifyRootErr(err)
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return nil, 0, ErrSymlinkViolation
	}

	f, err := dirRoot.Open(base)
	if err != nil {
		return nil, 0, classifyRootErr(err)
	}

	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	if !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, 0, ErrSymlinkViolation
	}
	if st.Size() > maxBytes {
		_ = f.Close()
		return nil, 0, ErrByteBudget
	}
	return f, st.Size(), nil
}

// Get reads key via os.OpenRoot while verifying regular-file and symlink safety and maxBytes.
func (s *LocalFS) Get(ctx context.Context, key string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	f, _, err := s.OpenRead(ctx, key, maxBytes)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(&ctxReader{ctx: ctx, r: f}, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrByteBudget
	}
	return data, nil
}

// Delete removes key idempotently inside os.OpenRoot (no error if absent).
func (s *LocalFS) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}

	root, err := s.openRoot(false)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	}
	defer root.Close()

	parts := strings.Split(key, "/")
	dirRoot, ownLeaf, base, err := openParentDirRoot(root, parts, false)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	}
	if ownLeaf {
		defer dirRoot.Close()
	}

	st, err := dirRoot.Lstat(base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return classifyRootErr(err)
	}
	if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
		return ErrSymlinkViolation
	}
	if err := dirRoot.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		return classifyRootErr(err)
	}
	return nil
}

func (s *LocalFS) atomicWriteRoot(key string, writeFn func(f *os.File) error) error {
	root, err := s.openRoot(true)
	if err != nil {
		return err
	}
	defer root.Close()

	parts := strings.Split(key, "/")
	dirRoot, ownLeaf, base, err := openParentDirRoot(root, parts, true)
	if err != nil {
		return err
	}
	if ownLeaf {
		defer dirRoot.Close()
	}

	if st, err := dirRoot.Lstat(base); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			return ErrSymlinkViolation
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return classifyRootErr(err)
	}

	tmpName := uuid.NewString() + ".tmp"
	f, err := dirRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create temp asset: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = dirRoot.Remove(tmpName)
		}
	}()

	if err := writeFn(f); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}

	realRoot, err := filepath.EvalSymlinks(s.root)
	if err != nil {
		return fmt.Errorf("eval storage root: %w", err)
	}
	targetDir := filepath.Join(append([]string{realRoot}, parts[:len(parts)-1]...)...)
	realDir, err := filepath.EvalSymlinks(targetDir)
	if err != nil || (realDir != realRoot && !strings.HasPrefix(realDir, realRoot+string(filepath.Separator))) {
		return ErrSymlinkViolation
	}
	if err := os.Rename(filepath.Join(realDir, tmpName), filepath.Join(realDir, base)); err != nil {
		return fmt.Errorf("commit temp asset: %w", err)
	}
	cleanup = false
	return nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}
