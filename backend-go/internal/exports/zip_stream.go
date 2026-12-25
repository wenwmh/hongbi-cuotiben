package exports

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// StreamPlannedAssetsToZip writes every planned figure asset into zw sequentially,
// reusing a single 32 KiB buffer and closing each handle immediately (O(1) heap).
func StreamPlannedAssetsToZip(
	ctx context.Context,
	zw *zip.Writer,
	plan *AssetPlan,
	store AssetStore,
	transcoder Transcoder,
	modTime time.Time,
	writtenBytes *int64,
) error {
	if plan == nil {
		return nil
	}
	return streamPlannedAssetsToZip(ctx, zw, plan, store, transcoder, modTime, plan.maxBytes(), writtenBytes)
}

func streamPlannedAssetsToZip(
	ctx context.Context,
	zw *zip.Writer,
	plan *AssetPlan,
	store AssetStore,
	transcoder Transcoder,
	modTime time.Time,
	limit int64,
	writtenBytes *int64,
) error {
	if plan == nil {
		return nil
	}
	if limit <= 0 {
		limit = MaxBundleBytes
	}
	buf := make([]byte, streamCopyBufSize)
	for _, asset := range plan.Assets {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := ValidateZipFigurePath(asset.ZipPath); err != nil {
			return err
		}
		var remaining int64
		if writtenBytes != nil {
			remaining = limit - *writtenBytes
			if remaining <= 0 {
				return ErrBundleTooLarge
			}
		}
		if err := writeOnePlannedAsset(ctx, zw, asset, store, transcoder, modTime, remaining, buf, writtenBytes); err != nil {
			return err
		}
	}
	return nil
}

func writeOnePlannedAsset(
	ctx context.Context,
	zw *zip.Writer,
	asset *PlannedAsset,
	store AssetStore,
	transcoder Transcoder,
	modTime time.Time,
	remaining int64,
	buf []byte,
	writtenBytes *int64,
) error {
	switch asset.Kind {
	case "raster":
		if store == nil {
			return fmt.Errorf("%w (%s): asset store unavailable", ErrAssetReadFailed, asset.ZipPath)
		}
		rc, expectedSize, err := store.OpenStream(ctx, asset.StorageKey, MaxFigureBytes)
		if err != nil {
			return wrapAssetReadErr(asset.ZipPath, err)
		}
		fw, err := zw.CreateHeader(&zip.FileHeader{
			Name:     asset.ZipPath,
			Method:   zip.Store,
			Modified: modTime,
		})
		if err != nil {
			_ = rc.Close()
			return err
		}
		capBytes := MaxFigureBytes
		if writtenBytes != nil && remaining < capBytes {
			capBytes = remaining
		}
		n, copyErr := io.CopyBuffer(fw, io.LimitReader(rc, capBytes+1), buf)
		closeErr := rc.Close()
		if copyErr != nil {
			return wrapAssetReadErr(asset.ZipPath, copyErr)
		}
		if closeErr != nil {
			return wrapAssetReadErr(asset.ZipPath, closeErr)
		}
		if n > capBytes {
			if writtenBytes != nil && capBytes < MaxFigureBytes {
				return ErrBundleTooLarge
			}
			return storage.ErrByteBudget
		}
		if expectedSize > 0 && n != expectedSize {
			return fmt.Errorf("%w (%s): truncated read %d/%d", ErrAssetReadFailed, asset.ZipPath, n, expectedSize)
		}
		if writtenBytes != nil {
			*writtenBytes += n
		}
		return nil

	case "raster_to_png":
		if store == nil {
			return fmt.Errorf("%w (%s): asset store unavailable", ErrAssetReadFailed, asset.ZipPath)
		}
		if transcoder == nil {
			return fmt.Errorf("%w (%s): transcoder unavailable", ErrAssetTranscodeFailed, asset.ZipPath)
		}
		rc, expectedSize, err := store.OpenStream(ctx, asset.StorageKey, MaxFigureBytes)
		if err != nil {
			return wrapAssetReadErr(asset.ZipPath, err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(rc, MaxFigureBytes+1))
		closeErr := rc.Close()
		if readErr != nil {
			return wrapAssetReadErr(asset.ZipPath, readErr)
		}
		if closeErr != nil {
			return wrapAssetReadErr(asset.ZipPath, closeErr)
		}
		if int64(len(raw)) > MaxFigureBytes {
			return storage.ErrByteBudget
		}
		if expectedSize > 0 && int64(len(raw)) != expectedSize {
			return fmt.Errorf("%w (%s): truncated read %d/%d", ErrAssetReadFailed, asset.ZipPath, len(raw), expectedSize)
		}
		pngBytes, err := transcoder.RasterToPNG(ctx, raw, asset.MIME)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
				errors.Is(err, storage.ErrByteBudget) || errors.Is(err, ErrRasterPixelBomb) {
				return err
			}
			return fmt.Errorf("%w (%s): %v", ErrAssetTranscodeFailed, asset.ZipPath, err)
		}
		if len(pngBytes) == 0 {
			return fmt.Errorf("%w (%s): empty output", ErrAssetTranscodeFailed, asset.ZipPath)
		}
		return writeZipBytes(zw, asset.ZipPath, zip.Store, modTime, pngBytes, remaining, writtenBytes)

	case "svg":
		return writeZipBytes(zw, asset.ZipPath, zip.Deflate, modTime, []byte(asset.CleanSVG), remaining, writtenBytes)

	case "svg_to_png":
		pngBytes := asset.PreRenderedPNG
		if len(pngBytes) == 0 {
			if transcoder == nil {
				return fmt.Errorf("%w (%s): transcoder unavailable", ErrAssetTranscodeFailed, asset.ZipPath)
			}
			var err error
			pngBytes, err = transcoder.SVGToPNG(ctx, asset.CleanSVG)
			if err != nil {
				if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
					errors.Is(err, storage.ErrByteBudget) || errors.Is(err, ErrRasterPixelBomb) {
					return err
				}
				return fmt.Errorf("%w (%s): %v", ErrAssetTranscodeFailed, asset.ZipPath, err)
			}
			if len(pngBytes) == 0 {
				return fmt.Errorf("%w (%s): empty output", ErrAssetTranscodeFailed, asset.ZipPath)
			}
		}
		return writeZipBytes(zw, asset.ZipPath, zip.Store, modTime, pngBytes, remaining, writtenBytes)
	default:
		return fmt.Errorf("%w (%s): unknown asset kind %q", ErrAssetReadFailed, asset.ZipPath, asset.Kind)
	}
}

func writeZipBytes(
	zw *zip.Writer,
	name string,
	method uint16,
	modTime time.Time,
	data []byte,
	remaining int64,
	writtenBytes *int64,
) error {
	if writtenBytes != nil && int64(len(data)) > remaining {
		return ErrBundleTooLarge
	}
	fw, err := zw.CreateHeader(&zip.FileHeader{
		Name:     name,
		Method:   method,
		Modified: modTime,
	})
	if err != nil {
		return err
	}
	n, err := fw.Write(data)
	if err != nil {
		return err
	}
	if writtenBytes != nil {
		*writtenBytes += int64(n)
	}
	return nil
}

// StreamDocumentZip streams a single rendered document (main.tex / paper.md / worksheet.md)
// followed by all planned figure assets directly into w with O(1) heap usage.
// On any error, zw.Close() is NEVER called so the partial output is never a valid ZIP archive.
func StreamDocumentZip(
	ctx context.Context,
	w io.Writer,
	entryName string,
	doc *ExportDocument,
	forLaTeX bool,
	opts RenderOptions,
	store AssetStore,
	transcoder Transcoder,
	now time.Time,
) error {
	limit := MaxBundleBytes
	if opts.Plan != nil {
		limit = opts.Plan.maxBytes()
	}
	return StreamDocumentZipWithLimit(ctx, w, limit, entryName, doc, forLaTeX, opts, store, transcoder, now)
}

// StreamDocumentZipWithLimit enforces an exact ceiling on final ZIP output bytes (including
// compressed/stored entries, ZIP local headers, and central directory). On any failure,
// zw.Close() is skipped so no deceptive readable partial ZIP can be produced.
func StreamDocumentZipWithLimit(
	ctx context.Context,
	w io.Writer,
	limit int64,
	entryName string,
	doc *ExportDocument,
	forLaTeX bool,
	opts RenderOptions,
	store AssetStore,
	transcoder Transcoder,
	now time.Time,
) error {
	if limit <= 0 {
		limit = MaxBundleBytes
	}
	bw := &budgetWriter{ctx: ctx, w: w, limit: limit}
	zw := zip.NewWriter(bw)

	fw, err := zw.CreateHeader(&zip.FileHeader{
		Name:     entryName,
		Method:   zip.Deflate,
		Modified: now,
	})
	if err != nil {
		return bw.normErr(err)
	}
	cw := &ctxWriter{ctx: ctx, w: fw}
	if forLaTeX {
		err = EmitLaTeX(cw, doc, opts)
	} else {
		err = EmitMarkdown(cw, doc, opts)
	}
	if err != nil {
		return bw.normErr(err)
	}

	if opts.Plan != nil {
		if err := streamPlannedAssetsToZip(ctx, zw, opts.Plan, store, transcoder, now, limit, nil); err != nil {
			return bw.normErr(err)
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return bw.normErr(err)
	}
	return nil
}

type budgetWriter struct {
	ctx      context.Context
	w        io.Writer
	n        int64
	limit    int64
	exceeded bool
}

func (b *budgetWriter) Write(p []byte) (int, error) {
	if b.ctx != nil {
		if err := b.ctx.Err(); err != nil {
			return 0, err
		}
	}
	if b.limit > 0 && b.n+int64(len(p)) > b.limit {
		b.exceeded = true
		return 0, ErrBundleTooLarge
	}
	n, err := b.w.Write(p)
	b.n += int64(n)
	if errors.Is(err, ErrBundleTooLarge) {
		b.exceeded = true
	}
	return n, err
}

func (b *budgetWriter) normErr(err error) error {
	if err != nil && b.exceeded {
		return ErrBundleTooLarge
	}
	return err
}

type ctxWriter struct {
	ctx context.Context
	w   io.Writer
}

func (c *ctxWriter) Write(p []byte) (int, error) {
	if c.ctx != nil {
		if err := c.ctx.Err(); err != nil {
			return 0, err
		}
	}
	return c.w.Write(p)
}
