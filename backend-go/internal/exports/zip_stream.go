package exports

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"strings"
	"time"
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
	buf := make([]byte, streamCopyBufSize)
	for _, asset := range plan.Assets {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := ValidateZipFigurePath(asset.ZipPath); err != nil {
			return err
		}
		remaining := MaxBundleBytes - *writtenBytes
		if remaining <= 0 {
			return ErrBundleBudgetExceeded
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
		rc, _, err := store.OpenStream(ctx, asset.StorageKey, MaxFigureBytes)
		if err != nil {
			return err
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
		if remaining < capBytes {
			capBytes = remaining
		}
		n, copyErr := io.CopyBuffer(fw, io.LimitReader(rc, capBytes+1), buf)
		closeErr := rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if n > capBytes {
			return ErrBundleBudgetExceeded
		}
		*writtenBytes += n
		return nil

	case "raster_to_png":
		rc, _, err := store.OpenStream(ctx, asset.StorageKey, MaxFigureBytes)
		if err != nil {
			return err
		}
		raw, readErr := io.ReadAll(io.LimitReader(rc, MaxFigureBytes+1))
		_ = rc.Close()
		if readErr != nil {
			return readErr
		}
		if int64(len(raw)) > MaxFigureBytes {
			return ErrBundleBudgetExceeded
		}
		pngBytes, err := transcoder.RasterToPNG(ctx, raw, asset.MIME)
		if err != nil {
			// Never truncate an already-started HTTP 200 ZIP on a corrupt mid-stream image.
			if isValidPNG(raw) {
				pngBytes = raw
			} else {
				pngBytes = fallback1x1WhitePNG()
			}
		}
		return writeZipBytes(zw, asset.ZipPath, zip.Store, modTime, pngBytes, remaining, writtenBytes)

	case "svg":
		return writeZipBytes(zw, asset.ZipPath, zip.Deflate, modTime, []byte(asset.CleanSVG), remaining, writtenBytes)

	case "svg_to_png":
		pngBytes := asset.PreRenderedPNG
		if len(pngBytes) == 0 {
			var err error
			pngBytes, err = transcoder.SVGToPNG(ctx, asset.CleanSVG)
			if err != nil {
				pngBytes = fallback1x1WhitePNG()
			}
		}
		return writeZipBytes(zw, asset.ZipPath, zip.Store, modTime, pngBytes, remaining, writtenBytes)
	}
	return nil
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
	if int64(len(data)) > remaining {
		return ErrBundleBudgetExceeded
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
	*writtenBytes += int64(n)
	return nil
}

// StreamDocumentZip streams a single rendered document (main.tex / paper.md / worksheet.md)
// followed by all planned figure assets directly into w with O(1) heap usage.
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
	zw := zip.NewWriter(w)
	var written int64

	fw, err := zw.CreateHeader(&zip.FileHeader{
		Name:     entryName,
		Method:   zip.Deflate,
		Modified: now,
	})
	if err != nil {
		_ = zw.Close()
		return err
	}
	cw := &countingWriter{w: fw, limit: MaxBundleBytes}
	if forLaTeX {
		err = EmitLaTeX(cw, doc, opts)
	} else {
		err = EmitMarkdown(cw, doc, opts)
	}
	if err != nil {
		_ = zw.Close()
		return err
	}
	written += cw.n

	if opts.Plan != nil {
		if err := StreamPlannedAssetsToZip(ctx, zw, opts.Plan, store, transcoder, now, &written); err != nil {
			_ = zw.Close()
			return err
		}
	}
	return zw.Close()
}

type countingWriter struct {
	w     io.Writer
	n     int64
	limit int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	if c.limit > 0 && c.n+int64(len(p)) > c.limit {
		return 0, ErrBundleBudgetExceeded
	}
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// StreamBatchMistakesZip streams the entire class mistakes package directly into w with O(1) heap.
func StreamBatchMistakesZip(
	ctx context.Context,
	w io.Writer,
	pkg *BatchMistakePackage,
	store AssetStore,
	now time.Time,
) error {
	zw := zip.NewWriter(w)
	var written int64

	if err := writeZipBytes(zw, "00_全班错题汇总说明.txt", zip.Deflate, now, []byte(pkg.SummaryText), MaxBundleBytes, &written); err != nil {
		_ = zw.Close()
		return err
	}
	if err := StreamPlannedAssetsToZip(ctx, zw, pkg.Plan, store, nil, now, &written); err != nil {
		_ = zw.Close()
		return err
	}

	usedNames := map[string]struct{}{}
	padWidth := 2
	if n := len(fmt.Sprint(len(pkg.Bundles))); n > padWidth {
		padWidth = n
	}
	for i, b := range pkg.Bundles {
		if err := ctx.Err(); err != nil {
			_ = zw.Close()
			return err
		}
		idxStr := fmt.Sprintf("%0*d", padWidth, i+1)
		safeName := SanitizeZipEntrySegment(b.Label, b.SubID)
		base := fmt.Sprintf("%s_%s_错题巩固卷", idxStr, safeName)
		htmlName := allocateStudentZipName(usedNames, base, ".html")
		mdName := strings.TrimSuffix(htmlName, ".html") + ".md"

		renderOpts := RenderOptions{
			ShowAnswers:         true,
			IncludeAnalysis:     true,
			IncludeAnswerSpace:  true,
			IncludeStudentWrong: true,
			Plan:                pkg.Plan,
		}
		fwHTML, err := zw.CreateHeader(&zip.FileHeader{Name: htmlName, Method: zip.Deflate, Modified: now})
		if err != nil {
			_ = zw.Close()
			return err
		}
		cwHTML := &countingWriter{w: fwHTML, limit: MaxBundleBytes - written}
		if err := EmitHTML(ctx, cwHTML, b.Doc, HTMLRenderOptions{RenderOptions: renderOpts, Store: store}); err != nil {
			_ = zw.Close()
			return err
		}
		written += cwHTML.n

		fwMD, err := zw.CreateHeader(&zip.FileHeader{Name: mdName, Method: zip.Deflate, Modified: now})
		if err != nil {
			_ = zw.Close()
			return err
		}
		cwMD := &countingWriter{w: fwMD, limit: MaxBundleBytes - written}
		if err := EmitMarkdown(cwMD, b.Doc, renderOpts); err != nil {
			_ = zw.Close()
			return err
		}
		written += cwMD.n
	}
	return zw.Close()
}

func allocateStudentZipName(used map[string]struct{}, base, ext string) string {
	cand := base + ext
	lowerCand := strings.ToLower(cand)
	if _, ok := used[lowerCand]; !ok {
		used[lowerCand] = struct{}{}
		return cand
	}
	for seq := 2; ; seq++ {
		cand = fmt.Sprintf("%s_%d%s", base, seq, ext)
		lowerCand = strings.ToLower(cand)
		if _, ok := used[lowerCand]; !ok {
			used[lowerCand] = struct{}{}
			return cand
		}
	}
}
