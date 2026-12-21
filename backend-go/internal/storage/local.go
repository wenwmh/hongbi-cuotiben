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
	PutStream(ctx context.Context, key string, r io.Reader) error
	Get(ctx context.Context, key string, maxBytes int64) ([]byte, error)
	Delete(ctx context.Context, key string) error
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

// LocalFS provides atomic, traversal-proof, symlink-checked storage compatible with assets_data.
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

// ResolvePath validates key and returns the resolved path within the storage root.
func (s *LocalFS) ResolvePath(key string, createDirs bool) (string, error) {
	if err := ValidateKey(key); err != nil {
		return "", err
	}
	if createDirs {
		if err := os.MkdirAll(s.root, 0o700); err != nil {
			return "", fmt.Errorf("mkdir storage root: %w", err)
		}
	}
	realRoot, err := filepath.EvalSymlinks(s.root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("eval storage root: %w", err)
	}

	parts := strings.Split(key, "/")
	cursor := realRoot
	prefix := realRoot + string(filepath.Separator)
	for _, seg := range parts[:len(parts)-1] {
		cursor = filepath.Join(cursor, seg)
		if createDirs {
			if err := os.Mkdir(cursor, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return "", fmt.Errorf("mkdir asset dir: %w", err)
			}
		}
		resolved, err := filepath.EvalSymlinks(cursor)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return "", ErrNotFound
			}
			return "", fmt.Errorf("eval asset dir: %w", err)
		}
		if resolved != cursor || !strings.HasPrefix(resolved, prefix) {
			return "", ErrSymlinkViolation
		}
	}

	target := filepath.Join(cursor, parts[len(parts)-1])
	if !strings.HasPrefix(target, prefix) {
		return "", ErrSymlinkViolation
	}
	return target, nil
}

// Put writes data atomically via a sibling temp file + rename.
func (s *LocalFS) Put(ctx context.Context, key string, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	dst, err := s.ResolvePath(key, true)
	if err != nil {
		return err
	}
	return atomicWrite(dst, func(f *os.File) error {
		_, err := f.Write(data)
		return err
	})
}

// PutStream streams r atomically to key via a sibling temp file + rename.
func (s *LocalFS) PutStream(ctx context.Context, key string, r io.Reader) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	dst, err := s.ResolvePath(key, true)
	if err != nil {
		return err
	}
	return atomicWrite(dst, func(f *os.File) error {
		_, err := io.Copy(f, &ctxReader{ctx: ctx, r: r})
		return err
	})
}

// Get reads key while verifying symlink safety and enforcing maxBytes.
func (s *LocalFS) Get(ctx context.Context, key string, maxBytes int64) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	file, err := s.ResolvePath(key, false)
	if err != nil {
		return nil, err
	}
	resolved, err := filepath.EvalSymlinks(file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if resolved != file {
		return nil, ErrSymlinkViolation
	}
	f, err := os.Open(file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st.Size() > maxBytes {
		return nil, ErrByteBudget
	}
	data, err := io.ReadAll(io.LimitReader(&ctxReader{ctx: ctx, r: f}, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrByteBudget
	}
	return data, nil
}

// Delete removes key idempotently (no error if absent).
func (s *LocalFS) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	file, err := s.ResolvePath(key, false)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	}
	if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func atomicWrite(dst string, writeFn func(f *os.File) error) error {
	tmp := filepath.Join(filepath.Dir(dst), uuid.NewString()+".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create temp asset: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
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
	if err := os.Rename(tmp, dst); err != nil {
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
