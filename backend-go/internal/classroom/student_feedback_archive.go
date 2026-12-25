package classroom

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func (s *Service) archiveRows(ctx context.Context, filter sqlcgen.ListStudentFeedbackArchiveParams) ([]sqlcgen.ListStudentFeedbackArchiveRow, error) {
	_, err := s.q.GetMembershipByClassAndStudent(ctx, sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: filter.ClassID, StudentID: filter.StudentID,
	})
	if db.IsNotFound(err) {
		return nil, errForbidden("没有权限")
	}
	if err != nil {
		return nil, err
	}
	rows, err := s.q.ListStudentFeedbackArchive(ctx, filter)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, errNotFound("该班级暂无已发还的成绩单可供下载")
	}
	return rows, nil
}

func archiveTitle(title string) string {
	title = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`/\:*?"<>|`, r) {
			return '_'
		}
		return r
	}, title)
	// Leave space for the numeric prefix and suffix on 255-byte file systems.
	for i := range title {
		if i >= 220 {
			title = title[:i]
			break
		}
	}
	return firstNonEmpty(strings.Trim(title, " ."), "作业")
}

func archiveMode(row sqlcgen.ListStudentFeedbackArchiveRow, requested string) string {
	if row.ShowAnswers && requested != "compact" {
		return "detailed"
	}
	return "compact"
}

func (s *Service) writeFeedbackArchive(ctx context.Context, dest io.Writer, rows []sqlcgen.ListStudentFeedbackArchiveRow, requested string) error {
	var manifest strings.Builder
	fmt.Fprintf(&manifest, "班级：%s\n导出时间：%s\n\n序号\t作业标题\t发还时间\t得分/满分\t导出模式\n", rows[0].ClassName, formatTime(s.now()))
	for i, row := range rows {
		fmt.Fprintf(&manifest, "%02d\t%s\t%s\t%s/%s\t%s\n", i+1, row.Title,
			firstNonEmpty(deref(formatTimePtr(row.ReturnedAt)), "-"), formatScoreNum(row.TotalScore, "-"), formatScoreNum(row.MaxScore, "-"), archiveMode(row, requested))
	}
	zw := zip.NewWriter(dest)
	entry, err := zw.Create("00_汇总清单.txt")
	if err != nil {
		return err
	}
	if _, err = io.WriteString(entry, manifest.String()); err != nil {
		return err
	}
	for i, row := range rows {
		pdf, err := s.exportSubmissionPDF(ctx, row.SubmissionID, archiveMode(row, requested))
		if err != nil {
			return err
		}
		if len(pdf) == 0 {
			return errConflict("成绩单为空，请重新导出")
		}
		name := fmt.Sprintf("%02d_%s_成绩单.pdf", i+1, archiveTitle(row.Title))
		entry, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			return err
		}
		if _, err = entry.Write(pdf); err != nil {
			return err
		}
	}
	return zw.Close()
}

func (s *Service) handleStudentFeedbackArchive(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	classID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	filter := sqlcgen.ListStudentFeedbackArchiveParams{ClassID: classID, StudentID: actor.ID}
	rows, err := s.archiveRows(r.Context(), filter)
	if err != nil {
		return err
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query["mode"]) > 1 {
		return errBadRequest("数据校验失败")
	}
	mode := query.Get("mode")
	if mode != "" && mode != "compact" {
		return errBadRequest("数据校验失败")
	}
	if ok, retry := s.archiveLimiter.take(actor.ID); !ok {
		return errTooMany("导出请求过于频繁，请稍后重试", retry)
	}

	spool, err := os.CreateTemp("", "hongbi-feedback-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(spool.Name())
	writeErr := s.writeFeedbackArchive(r.Context(), spool, rows, mode)
	closeErr := spool.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	file, err := os.Open(spool.Name())
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}

	// Rendering can take minutes. Recheck the entire authorization set and
	// answer policy in one query before committing any response bytes.
	live, err := s.archiveRows(r.Context(), filter)
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(rows, live) {
		return errConflict("成绩单已更新，请重新导出")
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("Content-Disposition", buildContentDisposition("attachment", archiveTitle(rows[0].ClassName)+"_成绩单.zip", "feedback.zip"))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if _, err := io.CopyN(w, file, info.Size()); err != nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}
