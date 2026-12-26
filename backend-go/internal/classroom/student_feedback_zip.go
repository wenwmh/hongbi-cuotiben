package classroom

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// Browser batches contain at most 48 MiB of PDF payload, except that one
// indivisible report (up to maxPDFResponseBytes) always makes progress.
const archivePartBytes = 48 << 20

func (s *Service) writeArchiveManifest(zw *zip.Writer, rows []sqlcgen.ListStudentFeedbackArchiveRow, requested string, offset int) error {
	var manifest strings.Builder
	fmt.Fprintf(&manifest, "班级：%s\n导出时间：%s\n\n序号\t作业标题\t发还时间\t得分/满分\t导出模式\n", rows[0].ClassName, formatTime(s.now()))
	for i, row := range rows {
		fmt.Fprintf(&manifest, "%02d\t%s\t%s\t%s/%s\t%s\n", offset+i+1, row.Title,
			firstNonEmpty(deref(formatTimePtr(row.ReturnedAt)), "-"), formatScoreNum(row.TotalScore, "-"), formatScoreNum(row.MaxScore, "-"), archiveMode(row, requested))
	}
	entry, err := zw.Create("00_汇总清单.txt")
	if err != nil {
		return err
	}
	_, err = io.WriteString(entry, manifest.String())
	return err
}

func (s *Service) writeFeedbackArchive(ctx context.Context, dest io.Writer, rows []sqlcgen.ListStudentFeedbackArchiveRow, mode string, offset int, batched bool) (int, error) {
	zw := zip.NewWriter(dest)
	// Preserve the original manifest-first layout for whole archives.
	if !batched {
		if err := s.writeArchiveManifest(zw, rows, mode, offset); err != nil {
			return 0, err
		}
	}
	end := offset
	var payload int64
	for end < len(rows) {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if batched && payload >= archivePartBytes {
			break
		}
		row := rows[end]
		name := fmt.Sprintf("%02d_%s_成绩单.pdf", end+1, archiveTitle(row.Title))
		size, err := s.appendArchivePDF(ctx, row.SubmissionID, archiveMode(row, mode), func(src io.Reader, size int64) error {
			if size <= 0 {
				return errConflict("成绩单为空，请重新导出")
			}
			if batched && payload > 0 && payload+size > archivePartBytes {
				return errPartFull
			}
			entry, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
			if err != nil {
				return err
			}
			_, err = io.CopyN(entry, src, size)
			return err
		})
		if errors.Is(err, errPartFull) {
			break
		}
		if err != nil {
			return 0, err
		}
		payload += size
		end++
	}
	if batched {
		if err := s.writeArchiveManifest(zw, rows[offset:end], mode, offset); err != nil {
			return 0, err
		}
	}
	return end, zw.Close()
}

var errPartFull = errors.New("archive part full")

// Stream warm local and S3 objects directly into the spool, retaining the
// regular PDF exporter's cache eligibility and post-read consistency checks.
// Cold renders still share singleflight with individual PDF downloads.
func (s *Service) appendArchivePDF(ctx context.Context, subID, mode string, write func(io.Reader, int64) error) (int64, error) {
	if store, ok := s.store.(storage.StreamReader); ok {
		snap, err := s.loadPDFSnapshot(ctx, subID)
		if err != nil {
			return 0, err
		}
		if key, usable := snap.cacheKey(mode); usable {
			src, size, err := store.OpenRead(ctx, key, maxPDFResponseBytes)
			if err == nil {
				defer src.Close()
				if err := write(src, size); err != nil {
					return 0, err
				}
				return size, s.checkCachedPDF(ctx, snap.sub, key, mode, mustJSON(snap.results))
			}
			if !errors.Is(err, storage.ErrNotFound) {
				return 0, err
			}
		}
	}
	pdf, err := s.exportSubmissionPDF(ctx, subID, mode)
	if err != nil {
		return 0, err
	}
	size := int64(len(pdf))
	return size, write(bytes.NewReader(pdf), size)
}
