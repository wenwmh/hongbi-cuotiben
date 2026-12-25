package exports

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// StreamBatchMistakesZip streams the entire class mistakes package directly into w with O(1) heap.
// On any error (including any single student's render or asset failure), zw.Close() is NEVER called.
func StreamBatchMistakesZip(
	ctx context.Context,
	w io.Writer,
	pkg *BatchMistakePackage,
	store AssetStore,
	now time.Time,
) error {
	limit := MaxBundleBytes
	if pkg != nil && pkg.Plan != nil {
		limit = pkg.Plan.maxBytes()
	}
	return StreamBatchMistakesZipWithLimit(ctx, w, limit, pkg, store, now)
}

// StreamBatchMistakesZipWithLimit streams a class mistakes ZIP enforcing exact total output bytes <= limit.
// On any error, zw.Close() is skipped so no deceptive readable partial ZIP can be produced.
func StreamBatchMistakesZipWithLimit(
	ctx context.Context,
	w io.Writer,
	limit int64,
	pkg *BatchMistakePackage,
	store AssetStore,
	now time.Time,
) error {
	if pkg == nil {
		return errors.New("batch mistake package is nil")
	}
	if limit <= 0 {
		limit = MaxBundleBytes
	}
	bw := &budgetWriter{ctx: ctx, w: w, limit: limit}
	zw := zip.NewWriter(bw)

	if err := writeZipBytes(zw, "00_全班错题汇总说明.txt", zip.Deflate, now, []byte(pkg.SummaryText), 0, nil); err != nil {
		return bw.normErr(err)
	}
	if err := streamPlannedAssetsToZip(ctx, zw, pkg.Plan, store, nil, now, limit, nil); err != nil {
		return bw.normErr(err)
	}

	usedNames := map[string]struct{}{}
	padWidth := 2
	if n := len(fmt.Sprint(len(pkg.Bundles))); n > padWidth {
		padWidth = n
	}
	for i, b := range pkg.Bundles {
		if err := ctx.Err(); err != nil {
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
			return bw.normErr(err)
		}
		if err := EmitHTML(ctx, &ctxWriter{ctx: ctx, w: fwHTML}, b.Doc, HTMLRenderOptions{RenderOptions: renderOpts, Store: store}); err != nil {
			return bw.normErr(err)
		}

		fwMD, err := zw.CreateHeader(&zip.FileHeader{Name: mdName, Method: zip.Deflate, Modified: now})
		if err != nil {
			return bw.normErr(err)
		}
		if err := EmitMarkdown(&ctxWriter{ctx: ctx, w: fwMD}, b.Doc, renderOpts); err != nil {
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
