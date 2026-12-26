package classroom

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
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

var archiveVersionPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// A continuation is only a position in the current authorized set. Bind it
// to the exact ordered rows so edits between downloads cannot shift reports.
func archivePart(query url.Values, rows []sqlcgen.ListStudentFeedbackArchiveRow) (int, string, error) {
	if !query.Has("part") {
		return 0, "", nil
	}
	token := query.Get("part")
	version := fmt.Sprintf("%x", sha256.Sum256(mustJSON(rows)))
	if token == "start" {
		return 0, version, nil
	}
	raw, previous, ok := strings.Cut(token, ".")
	offset, err := strconv.Atoi(raw)
	if !ok || err != nil || strconv.Itoa(offset) != raw || offset < 1 || offset >= 50 || !archiveVersionPattern.MatchString(previous) {
		return 0, "", errBadRequest("分批参数无效")
	}
	if offset >= len(rows) || previous != version {
		return 0, "", errConflict("成绩单已更新，请从第一批重新下载")
	}
	return offset, version, nil
}

func archiveError(err error) error {
	switch {
	case errors.Is(err, context.Canceled):
		return &StatusError{Status: 499, Message: "已取消下载"}
	case errors.Is(err, context.DeadlineExceeded):
		return errServiceUnavailable("打包超时，请分批下载")
	case errors.Is(err, exports.ErrBundleTooLarge):
		return errPayloadTooLarge("压缩包超过 384 MiB，请分批下载")
	case errors.Is(err, exports.ErrSpoolBudgetExhausted):
		return errServiceUnavailable("正在打包其他成绩单，请稍后重试")
	case exports.IsSpaceError(err):
		return errServiceUnavailable(exports.ErrSpoolSpace.Error())
	case exports.IsSpoolIOError(err):
		return errServiceUnavailable(exports.ErrSpoolUnavailable.Error())
	default:
		return err
	}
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
	if err != nil || len(query["mode"]) > 1 || len(query["part"]) > 1 {
		return errBadRequest("数据校验失败")
	}
	mode := query.Get("mode")
	if mode != "" && mode != "compact" {
		return errBadRequest("数据校验失败")
	}
	offset, version, err := archivePart(query, rows)
	if err != nil {
		return err
	}
	limiter := s.archiveLimiter
	if offset > 0 {
		limiter = s.archiveResumeLimiter
	}

	// Leave time to return an error before the proxy's 180 s header timeout.
	ctx, cancel := context.WithTimeout(r.Context(), 150*time.Second)
	defer cancel()
	spool, err := s.archiveSpool.Open(ctx, actor.ID)
	if err != nil {
		return archiveError(err)
	}
	defer spool.Cleanup()
	if ok, retry := limiter.take(actor.ID); !ok {
		return errTooMany(fmt.Sprintf("导出请求过于频繁，请 %d 秒后重试", retry), retry)
	}
	end, err := s.writeFeedbackArchive(ctx, spool, rows, mode, offset, version != "")
	var size int64
	if err == nil {
		size, err = spool.Finalize(ctx)
	}
	if err != nil {
		// A volume may run out of space after admission, including during Sync.
		if exports.IsSpoolIOError(err) || errors.Is(err, exports.ErrSpoolBudgetExhausted) {
			limiter.refund(actor.ID)
		}
		return archiveError(err)
	}

	// Rendering may outlive a login or membership. Only commit headers
	// after re-authentication and a fresh check of every row and answer policy.
	current, err := s.bridge.RequireStudent(r.WithContext(ctx))
	if err != nil {
		return archiveError(err)
	}
	if current.ID != actor.ID {
		return errForbidden("没有权限")
	}
	live, err := s.archiveRows(ctx, filter)
	if err != nil {
		return archiveError(err)
	}
	if !reflect.DeepEqual(rows, live) {
		return errConflict("成绩单已更新，请重新导出")
	}
	if err := ctx.Err(); err != nil {
		return archiveError(err)
	}

	suffix := ""
	if end < len(rows) {
		w.Header().Set("X-Archive-Next", fmt.Sprintf("%d.%s", end, version))
	}
	if offset > 0 || end < len(rows) {
		suffix = fmt.Sprintf("_%02d-%02d", offset+1, end)
	}
	w.Header().Set("X-Archive-Count", strconv.Itoa(end-offset))
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Disposition", buildContentDisposition("attachment", archiveTitle(rows[0].ClassName)+"_成绩单"+suffix+".zip", "feedback"+suffix+".zip"))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	spool.StreamToHTTP(r.Context(), w, s.logger)
	return nil
}
