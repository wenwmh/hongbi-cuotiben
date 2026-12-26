package exports

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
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

	errSpoolWriteFailed = errors.New("export spool write failed")
)

func (sf *spoolFile) StreamToHTTP(ctx context.Context, w http.ResponseWriter, logger *slog.Logger) {
	streamSpoolToHTTP(ctx, w, sf.file, sf.written, logger)
}

func streamSpoolToHTTP(
	ctx context.Context,
	w http.ResponseWriter,
	r io.Reader,
	expectedSize int64,
	logger *slog.Logger,
) {
	buf := make([]byte, streamCopyBufSize)
	rc := http.NewResponseController(w)
	hardDeadline := time.Now().Add(spoolMaxTransferDuration)
	var sent int64
	for {
		if ctx.Err() != nil {
			return
		}
		nr, readErr := r.Read(buf)
		if nr > 0 {
			chunkDeadline := time.Now().Add(spoolChunkWriteTimeout)
			if chunkDeadline.After(hardDeadline) {
				chunkDeadline = hardDeadline
			}
			_ = rc.SetWriteDeadline(chunkDeadline)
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
		errors.Is(err, errSpoolWriteFailed) ||
		errors.Is(err, storage.ErrByteBudget) || errors.Is(err, ErrRasterPixelBomb) ||
		errors.Is(err, ErrAssetMissing) || errors.Is(err, ErrAssetReadFailed) ||
		errors.Is(err, ErrAssetTranscodeFailed) {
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
	case errors.Is(err, errSpoolWriteFailed):
		return err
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
