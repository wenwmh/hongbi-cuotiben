package exports

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	MaxFigureBytes    int64 = 5_000_000
	MaxBundleBytes    int64 = 128_000_000
	streamCopyBufSize       = 32 * 1024
)

// AssetInfo describes the verified metadata of a stored raster image.
type AssetInfo struct {
	Size int64
	MIME string
	Ext  string
}

// AssetStore provides O(1) stat/sniff and streaming reads for export figures.
type AssetStore interface {
	StatAndSniff(ctx context.Context, key string, maxBytes int64) (AssetInfo, error)
	OpenStream(ctx context.Context, key string, maxBytes int64) (io.ReadCloser, int64, error)
}

// DetectRasterMIME identifies PNG, JPEG, or WebP from leading magic bytes.
func DetectRasterMIME(head []byte) (mime string, ext string, ok bool) {
	if len(head) >= 4 && head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4e && head[3] == 0x47 {
		return "image/png", "png", true
	}
	if len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff {
		return "image/jpeg", "jpg", true
	}
	if len(head) >= 12 &&
		string(head[0:4]) == "RIFF" &&
		string(head[8:12]) == "WEBP" {
		return "image/webp", "webp", true
	}
	return "", "", false
}

// LocalStreamStore implements AssetStore directly over a local directory using
// Go 1.24 os.OpenRoot for traversal-proof, symlink-proof O(1) streaming.
type LocalStreamStore struct {
	root string
}

// NewLocalStreamStore creates a LocalStreamStore rooted at dir.
func NewLocalStreamStore(dir string) (*LocalStreamStore, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("storage root directory is required")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("resolve storage root: %w", err)
	}
	return &LocalStreamStore{root: abs}, nil
}

// WrapStorage returns a LocalStreamStore when localRoot is non-empty, or adapts store.
func WrapStorage(store storage.Store, localRoot string) AssetStore {
	if strings.TrimSpace(localRoot) != "" {
		if ls, err := NewLocalStreamStore(localRoot); err == nil {
			return ls
		}
	}
	return &fallbackAssetStore{store: store}
}

func (s *LocalStreamStore) openFile(ctx context.Context, key string, maxBytes int64) (*os.File, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if err := storage.ValidateKey(key); err != nil {
		return nil, 0, err
	}
	if maxBytes <= 0 {
		maxBytes = MaxFigureBytes
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, storage.ErrNotFound
		}
		return nil, 0, err
	}
	defer root.Close()

	parts := strings.Split(key, "/")
	cur := root
	owned := false
	for _, seg := range parts[:len(parts)-1] {
		st, statErr := cur.Lstat(seg)
		if statErr != nil {
			if owned {
				_ = cur.Close()
			}
			if errors.Is(statErr, os.ErrNotExist) {
				return nil, 0, storage.ErrNotFound
			}
			return nil, 0, statErr
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			if owned {
				_ = cur.Close()
			}
			return nil, 0, storage.ErrSymlinkViolation
		}
		next, openErr := cur.OpenRoot(seg)
		if owned {
			_ = cur.Close()
		}
		if openErr != nil {
			if errors.Is(openErr, os.ErrNotExist) {
				return nil, 0, storage.ErrNotFound
			}
			return nil, 0, openErr
		}
		cur = next
		owned = true
	}
	if owned {
		defer cur.Close()
	}

	base := parts[len(parts)-1]
	lst, err := cur.Lstat(base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, storage.ErrNotFound
		}
		return nil, 0, err
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return nil, 0, storage.ErrSymlinkViolation
	}
	f, err := cur.Open(base)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	if !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, 0, storage.ErrSymlinkViolation
	}
	if st.Size() <= 0 || st.Size() > maxBytes {
		_ = f.Close()
		return nil, 0, storage.ErrByteBudget
	}
	return f, st.Size(), nil
}

// StatAndSniff reads only the first 16 bytes of key to verify magic header and size.
func (s *LocalStreamStore) StatAndSniff(ctx context.Context, key string, maxBytes int64) (AssetInfo, error) {
	f, size, err := s.openFile(ctx, key, maxBytes)
	if err != nil {
		return AssetInfo{}, err
	}
	defer f.Close()
	var head [16]byte
	n, err := io.ReadFull(f, head[:])
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return AssetInfo{}, err
	}
	mime, ext, ok := DetectRasterMIME(head[:n])
	if !ok {
		return AssetInfo{}, errors.New("unsupported raster format")
	}
	return AssetInfo{Size: size, MIME: mime, Ext: ext}, nil
}

// OpenStream opens key for sequential streaming without loading the object into RAM.
func (s *LocalStreamStore) OpenStream(ctx context.Context, key string, maxBytes int64) (io.ReadCloser, int64, error) {
	f, size, err := s.openFile(ctx, key, maxBytes)
	if err != nil {
		return nil, 0, err
	}
	return &ctxReadCloser{ctx: ctx, rc: f}, size, nil
}

type ctxReadCloser struct {
	ctx context.Context
	rc  io.ReadCloser
}

func (c *ctxReadCloser) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.rc.Read(p)
}

func (c *ctxReadCloser) Close() error { return c.rc.Close() }

type fallbackAssetStore struct {
	store storage.Store
}

func (f *fallbackAssetStore) StatAndSniff(ctx context.Context, key string, maxBytes int64) (AssetInfo, error) {
	if f.store == nil {
		return AssetInfo{}, storage.ErrNotFound
	}
	if maxBytes <= 0 {
		maxBytes = MaxFigureBytes
	}
	data, err := f.store.Get(ctx, key, maxBytes)
	if err != nil {
		return AssetInfo{}, err
	}
	mime, ext, ok := DetectRasterMIME(data)
	if !ok {
		return AssetInfo{}, errors.New("unsupported raster format")
	}
	return AssetInfo{Size: int64(len(data)), MIME: mime, Ext: ext}, nil
}

func (f *fallbackAssetStore) OpenStream(ctx context.Context, key string, maxBytes int64) (io.ReadCloser, int64, error) {
	if f.store == nil {
		return nil, 0, storage.ErrNotFound
	}
	if maxBytes <= 0 {
		maxBytes = MaxFigureBytes
	}
	data, err := f.store.Get(ctx, key, maxBytes)
	if err != nil {
		return nil, 0, err
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
}
