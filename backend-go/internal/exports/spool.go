package exports

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	// DefaultMaxConcurrentSpools caps simultaneous on-disk export spools.
	DefaultMaxConcurrentSpools = 4
	// DefaultMaxSpoolTotalBytes caps aggregate in-flight spool bytes across all exports (256 MiB).
	DefaultMaxSpoolTotalBytes int64 = 256 * 1024 * 1024
	spoolRetryAfterSec              = 5
)

type bundleTooLargeError struct{}

func (bundleTooLargeError) Error() string {
	return "导出文件总大小超出限制，请分卷导出"
}

// Is preserves backward compatibility for callers matching ErrBundleBudgetExceeded.
func (bundleTooLargeError) Is(target error) bool { return target == ErrBundleBudgetExceeded }

var (
	// ErrBundleTooLarge indicates the actual written export payload exceeded MaxBundleBytes (HTTP 413).
	ErrBundleTooLarge error = bundleTooLargeError{}
	// ErrSpoolBudgetExhausted indicates concurrent export spool slots or disk budget is saturated (HTTP 503).
	ErrSpoolBudgetExhausted = errors.New("当前导出任务繁忙，请稍后重试")
	// ErrAssetMissing indicates a planned figure vanished from storage before streaming completed (HTTP 409).
	ErrAssetMissing = errors.New("导出配图资源已缺失或发生变更，请刷新后重试")
	// ErrAssetReadFailed indicates a storage I/O error while streaming a planned figure (HTTP 502).
	ErrAssetReadFailed = errors.New("读取导出配图资源失败，请稍后重试")
	// ErrAssetTranscodeFailed indicates raster or SVG transcoding failed mid-export (HTTP 502).
	ErrAssetTranscodeFailed = errors.New("导出配图转码处理失败，请检查图片后重试")
)

type spoolManager struct {
	dir            string
	maxBundleBytes int64
	maxConcurrent  int
	maxTotalBytes  int64
	sem            chan struct{}

	mu            sync.Mutex
	inFlightBytes int64
}

func newSpoolManager(dir string, maxBundleBytes int64, maxConcurrent int, maxTotalBytes int64) *spoolManager {
	cleanDir := strings.TrimSpace(dir)
	if cleanDir == "" {
		cleanDir = filepath.Join(os.TempDir(), "hongbi-exports-spool")
	}
	if maxBundleBytes <= 0 {
		maxBundleBytes = MaxBundleBytes
	}
	if maxConcurrent <= 0 {
		maxConcurrent = DefaultMaxConcurrentSpools
	}
	if maxTotalBytes <= 0 {
		maxTotalBytes = DefaultMaxSpoolTotalBytes
	}
	return &spoolManager{
		dir:            cleanDir,
		maxBundleBytes: maxBundleBytes,
		maxConcurrent:  maxConcurrent,
		maxTotalBytes:  maxTotalBytes,
		sem:            make(chan struct{}, maxConcurrent),
	}
}

func (m *spoolManager) Open(ctx context.Context) (*spoolFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case m.sem <- struct{}{}:
	default:
		return nil, ErrSpoolBudgetExhausted
	}

	m.mu.Lock()
	saturated := m.inFlightBytes >= m.maxTotalBytes
	m.mu.Unlock()
	if saturated {
		<-m.sem
		return nil, ErrSpoolBudgetExhausted
	}

	if err := os.MkdirAll(m.dir, 0o750); err != nil {
		<-m.sem
		return nil, fmt.Errorf("create export spool dir: %w", err)
	}
	f, err := os.CreateTemp(m.dir, "export-*.tmp")
	if err != nil {
		<-m.sem
		return nil, fmt.Errorf("create export spool file: %w", err)
	}
	return &spoolFile{
		ctx:   ctx,
		mgr:   m,
		file:  f,
		path:  f.Name(),
		limit: m.maxBundleBytes,
	}, nil
}

type spoolFile struct {
	ctx      context.Context
	mgr      *spoolManager
	file     *os.File
	path     string
	limit    int64
	written  int64
	reserved int64
	cleaned  bool
}

func (sf *spoolFile) Write(p []byte) (int, error) {
	if err := sf.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) == 0 {
		return 0, nil
	}
	want := int64(len(p))
	if sf.written+want > sf.limit {
		return 0, ErrBundleTooLarge
	}

	sf.mgr.mu.Lock()
	if sf.mgr.inFlightBytes+want > sf.mgr.maxTotalBytes {
		sf.mgr.mu.Unlock()
		return 0, ErrSpoolBudgetExhausted
	}
	sf.mgr.inFlightBytes += want
	sf.mgr.mu.Unlock()
	sf.reserved += want

	n, err := sf.file.Write(p)
	sf.written += int64(n)
	return n, err
}

func (sf *spoolFile) Finalize(ctx context.Context) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	st, err := sf.file.Stat()
	if err != nil {
		return 0, err
	}
	size := st.Size()
	if size > sf.limit {
		return 0, ErrBundleTooLarge
	}
	if _, err := sf.file.Seek(0, io.SeekStart); err != nil {
		return 0, err
	}
	return size, nil
}

func (sf *spoolFile) Cleanup() {
	if sf == nil || sf.cleaned {
		return
	}
	sf.cleaned = true
	if sf.file != nil {
		_ = sf.file.Close()
		sf.file = nil
	}
	if sf.path != "" {
		_ = os.Remove(sf.path)
		sf.path = ""
	}
	sf.mgr.mu.Lock()
	sf.mgr.inFlightBytes -= sf.reserved
	if sf.mgr.inFlightBytes < 0 {
		sf.mgr.inFlightBytes = 0
	}
	sf.mgr.mu.Unlock()
	sf.reserved = 0
	<-sf.mgr.sem
}

func streamSpoolToHTTP(
	ctx context.Context,
	w http.ResponseWriter,
	r io.Reader,
	expectedSize int64,
	logger *slog.Logger,
) {
	buf := make([]byte, streamCopyBufSize)
	var sent int64
	for {
		if ctx.Err() != nil {
			return
		}
		nr, readErr := r.Read(buf)
		if nr > 0 {
			nw, writeErr := w.Write(buf[:nr])
			sent += int64(nw)
			if writeErr != nil {
				if logger != nil {
					logger.Warn("export response write interrupted", "sent", sent, "expected", expectedSize, "err", writeErr)
				}
				return
			}
			if nw != nr {
				if logger != nil {
					logger.Error("export response short write", "sent", sent, "expected", expectedSize)
				}
				panic(http.ErrAbortHandler)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				if sent != expectedSize {
					if logger != nil {
						logger.Error("export spool truncated during response", "sent", sent, "expected", expectedSize)
					}
					panic(http.ErrAbortHandler)
				}
				return
			}
			if logger != nil {
				logger.Error("export spool read failed after HTTP 200", "sent", sent, "expected", expectedSize, "err", readErr)
			}
			panic(http.ErrAbortHandler)
		}
	}
}

func wrapAssetReadErr(ref string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, ErrBundleTooLarge) || errors.Is(err, ErrSpoolBudgetExhausted) ||
		errors.Is(err, storage.ErrByteBudget) || errors.Is(err, ErrRasterPixelBomb) {
		return err
	}
	if errors.Is(err, storage.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w (%s): %v", ErrAssetMissing, ref, err)
	}
	return fmt.Errorf("%w (%s): %v", ErrAssetReadFailed, ref, err)
}

func classifyExportStreamError(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := IsStatusError(err); ok {
		return err
	}
	switch {
	case errors.Is(err, ErrBundleTooLarge):
		return errPayloadTooLarge(ErrBundleTooLarge.Error())
	case errors.Is(err, ErrBundleBudgetExceeded):
		return errConflict(ErrBundleBudgetExceeded.Error())
	case errors.Is(err, ErrSpoolBudgetExhausted):
		return errServiceUnavailable(ErrSpoolBudgetExhausted.Error(), spoolRetryAfterSec)
	case errors.Is(err, context.Canceled):
		return errClientClosed("客户端已取消导出请求")
	case errors.Is(err, context.DeadlineExceeded):
		return errGatewayTimeout("导出处理超时，请稍后重试")
	case errors.Is(err, storage.ErrByteBudget), errors.Is(err, ErrRasterPixelBomb):
		return errPayloadTooLarge("单个导出配图超出安全大小限制")
	case errors.Is(err, ErrAssetMissing), errors.Is(err, storage.ErrNotFound), errors.Is(err, os.ErrNotExist):
		return errConflict(ErrAssetMissing.Error())
	case errors.Is(err, ErrAssetTranscodeFailed):
		return errBadGateway(ErrAssetTranscodeFailed.Error())
	case errors.Is(err, ErrAssetReadFailed):
		return errBadGateway(ErrAssetReadFailed.Error())
	default:
		return err
	}
}
