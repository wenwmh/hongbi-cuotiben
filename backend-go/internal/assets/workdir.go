package assets

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	MaxDecodeImageDim    = 16000
	MaxDecodeImagePixels = int64(32_000_000)
	MaxAuditImagePixels  = int64(16_000_000)
)

// ErrImageTooLarge indicates a pixel-bomb or oversized raster dimension rejection.
var ErrImageTooLarge = errors.New("image dimensions exceed pixel budget")

// DecodeImageBounded validates raster headers with image.DecodeConfig before allocating pixels,
// defeating high-compression PNG/JPEG pixel bombs inside 256m containers.
func DecodeImageBounded(raw []byte, maxDim int, maxPixels int64) (image.Image, error) {
	if maxDim <= 0 {
		maxDim = MaxDecodeImageDim
	}
	if maxPixels <= 0 {
		maxPixels = MaxDecodeImagePixels
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxDim || cfg.Height > maxDim {
		return nil, fmt.Errorf("%w: %dx%d", ErrImageTooLarge, cfg.Width, cfg.Height)
	}
	if int64(cfg.Width)*int64(cfg.Height) > maxPixels {
		return nil, fmt.Errorf("%w: %dx%d", ErrImageTooLarge, cfg.Width, cfg.Height)
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	return img, nil
}

// ReadWorkFileLimited reads a py-tools output file strictly inside workDir using os.OpenRoot,
// verifying expectedRel/expectedPrefix, forbidding symlinks/traversal, and capping bytes.
func ReadWorkFileLimited(workDir, expectedRel, respRel string, exactMatch bool, maxBytes int64) ([]byte, error) {
	workDir = strings.TrimSpace(workDir)
	expectedRel = strings.TrimSpace(expectedRel)
	respRel = strings.TrimSpace(respRel)
	if workDir == "" || expectedRel == "" || respRel == "" {
		return nil, errors.New("empty work path")
	}
	if err := storage.ValidateKey(expectedRel); err != nil {
		return nil, fmt.Errorf("invalid expected work key: %w", err)
	}
	if err := storage.ValidateKey(respRel); err != nil {
		return nil, fmt.Errorf("invalid response work key: %w", err)
	}
	if exactMatch {
		if respRel != expectedRel {
			return nil, fmt.Errorf("work path mismatch: got %q want %q", respRel, expectedRel)
		}
	} else {
		prefix := strings.TrimRight(expectedRel, "/") + "/"
		if !strings.HasPrefix(respRel, prefix) {
			return nil, fmt.Errorf("work path %q outside expected dir %q", respRel, expectedRel)
		}
	}
	root, err := os.OpenRoot(workDir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()

	f, err := root.Open(filepath.FromSlash(respRel))
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("work output is not a regular file")
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, fmt.Errorf("work output exceeds %d byte budget", maxBytes)
	}
	var r io.Reader = f
	if maxBytes > 0 {
		r = io.LimitReader(f, maxBytes+1)
	}
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("work output exceeds %d byte budget", maxBytes)
	}
	return data, nil
}

// RemoveWorkPath removes a temporary file or directory strictly inside workDir and logs non-ErrNotExist failures.
func RemoveWorkPath(workDir, relPath string, isDir bool, logger *slog.Logger) {
	workDir = strings.TrimSpace(workDir)
	relPath = strings.TrimSpace(relPath)
	if workDir == "" || relPath == "" {
		return
	}
	if err := storage.ValidateKey(relPath); err != nil {
		return
	}
	root, err := os.OpenRoot(workDir)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && logger != nil {
			logger.Warn("failed to open workDir for cleanup", "workDir", workDir, "relPath", relPath, "err", err)
		}
		return
	}
	defer func() { _ = root.Close() }()

	nativeRel := filepath.FromSlash(relPath)
	if !isDir {
		if err := root.Remove(nativeRel); err != nil && !errors.Is(err, os.ErrNotExist) && logger != nil {
			logger.Warn("failed to remove work file", "relPath", relPath, "err", err)
		}
		return
	}
	if err := removeTreeInRoot(root, nativeRel); err != nil && !errors.Is(err, os.ErrNotExist) && logger != nil {
		logger.Warn("failed to remove work directory", "relPath", relPath, "err", err)
	}
}

func removeTreeInRoot(root *os.Root, rel string) error {
	f, err := root.Open(rel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	info, statErr := f.Stat()
	if statErr != nil {
		_ = f.Close()
		return statErr
	}
	if !info.IsDir() {
		_ = f.Close()
		return root.Remove(rel)
	}
	entries, readErr := f.ReadDir(-1)
	_ = f.Close()
	if readErr != nil {
		return readErr
	}
	var firstErr error
	for _, entry := range entries {
		child := filepath.Join(rel, entry.Name())
		if entry.IsDir() {
			if err := removeTreeInRoot(root, child); err != nil && firstErr == nil {
				firstErr = err
			}
		} else {
			if err := root.Remove(child); err != nil && !errors.Is(err, os.ErrNotExist) && firstErr == nil {
				firstErr = err
			}
		}
	}
	if err := root.Remove(rel); err != nil && !errors.Is(err, os.ErrNotExist) && firstErr == nil {
		firstErr = err
	}
	return firstErr
}
