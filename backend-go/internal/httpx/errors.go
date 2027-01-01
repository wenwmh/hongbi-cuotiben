package httpx

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

// AppError represents a structured HTTP error carrying a user-facing Chinese error message.
type AppError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *AppError) Error() string {
	return e.Message
}

func (e *AppError) HTTPStatus() int {
	return e.Status
}

func ErrBadRequest(msg string) *AppError {
	return &AppError{Status: http.StatusBadRequest, Message: msg}
}

func ErrUnauthorized(msg string) *AppError {
	return &AppError{Status: http.StatusUnauthorized, Message: msg}
}

func ErrForbidden(msg string) *AppError {
	return &AppError{Status: http.StatusForbidden, Message: msg}
}

func ErrNotFound(msg string) *AppError {
	return &AppError{Status: http.StatusNotFound, Message: msg}
}

func ErrConflict(msg string) *AppError {
	return &AppError{Status: http.StatusConflict, Message: msg}
}

func ErrPreconditionFailed(msg string) *AppError {
	return &AppError{Status: http.StatusPreconditionFailed, Message: msg}
}

func ErrTooManyRequests(msg string, retryAfterSec int) *AppError {
	return &AppError{Status: http.StatusTooManyRequests, Message: msg, RetryAfterSec: retryAfterSec}
}

func ErrPayloadTooLarge(msg string) *AppError {
	return &AppError{Status: http.StatusRequestEntityTooLarge, Message: msg}
}

func ErrUnsupportedMediaType(msg string) *AppError {
	return &AppError{Status: http.StatusUnsupportedMediaType, Message: msg}
}

type errorEnvelope struct {
	Error string `json:"error"`
}

// WriteJSON serializes v as UTF-8 JSON with the given HTTP status code.
// It buffers serialization before writing headers so encoding failures (e.g. NaN)
// never emit a truncated HTTP 200 empty response.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	buf, err := json.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"服务执行失败"}` + "\n"))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(buf, '\n'))
}

// WriteError maps err onto the uniform {"error":"..."} envelope matching apps/api/src/index.ts.
func WriteError(w http.ResponseWriter, logger *slog.Logger, err error) {
	if err == nil {
		return
	}
	var appErr *AppError
	if errors.As(err, &appErr) {
		if appErr.Status == http.StatusTooManyRequests && appErr.RetryAfterSec > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(appErr.RetryAfterSec))
		}
		WriteJSON(w, appErr.Status, errorEnvelope{Error: appErr.Message})
		return
	}

	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		WriteJSON(w, http.StatusRequestEntityTooLarge, errorEnvelope{
			Error: "上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）",
		})
		return
	}

	if db.IsNotFound(err) {
		WriteJSON(w, http.StatusNotFound, errorEnvelope{Error: "记录不存在"})
		return
	}

	if db.IsUniqueViolation(err) {
		WriteJSON(w, http.StatusConflict, errorEnvelope{Error: "记录已存在"})
		return
	}

	if db.IsForeignKeyViolation(err) {
		WriteJSON(w, http.StatusConflict, errorEnvelope{Error: "关联记录不存在或已变更"})
		return
	}

	if logger != nil {
		logger.Error("http request failed", "err", err)
	}
	WriteJSON(w, http.StatusInternalServerError, errorEnvelope{Error: "服务执行失败"})
}
