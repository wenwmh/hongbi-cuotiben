package classroom

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	isoTimeMillis             = "2006-01-02T15:04:05.000Z"
	defaultJSONBodyLimit      = 2 * 1024 * 1024
	imageJSONBodyLimit        = 24 * 1024 * 1024
	legacyUploadJSONBodyLimit = 48 * 1024 * 1024
	maxJoinLimiterBuckets     = 10000
	solveLeaseDuration        = 5 * time.Minute
)

var (
	validIDRe       = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	validUsernameRe = regexp.MustCompile(`^[a-z0-9_.-]{3,64}$`)
	validClassCode  = regexp.MustCompile(`^\d{6}$`)
)

// Actor identifies the authenticated caller bridged from httpx.
type Actor struct {
	ID       string
	Username string
	Role     string
	Prefs    json.RawMessage
}

// StatusError carries an HTTP status code, Chinese user message, and optional Retry-After seconds.
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError unwraps *StatusError.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func errBadRequest(msg string) error {
	return &StatusError{Status: http.StatusBadRequest, Message: msg}
}
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }
func errConflict(msg string) error  { return &StatusError{Status: http.StatusConflict, Message: msg} }
func errTooMany(msg string, retrySec int) error {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg, RetryAfterSec: retrySec}
}
func errPayloadTooLarge(msg string) error {
	return &StatusError{Status: http.StatusRequestEntityTooLarge, Message: msg}
}
func errUnsupportedMedia(msg string) error {
	return &StatusError{Status: http.StatusUnsupportedMediaType, Message: msg}
}

// Bridge decouples classroom handlers from httpx internals without touching server.go.
type Bridge interface {
	Authenticate(r *http.Request) (Actor, error)
	RequireTeacher(r *http.Request) (Actor, error)
	RequireStudent(r *http.Request) (Actor, error)
	ClientIP(r *http.Request) string
	TakeAILimit(userID string) error
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

// Deps groups dependencies for the classroom service.
type Deps struct {
	Pool       *pgxpool.Pool
	Store      storage.Store
	Bridge     Bridge
	PyToolsURL string
	PyToolsUDS string
	Logger     *slog.Logger
	NowFunc    func() time.Time
}

// Service implements Milestone 3-C classes, assignments, and student H5 portal routes.
type Service struct {
	pool              *pgxpool.Pool
	q                 *sqlcgen.Queries
	store             storage.Store
	bridge            Bridge
	riverClient       *river.Client[pgx.Tx]
	pdfClient         *pdfClient
	logger            *slog.Logger
	nowFn             func() time.Time
	joinIPFailLimiter *fixedWindowLimiter
	joinUserLimiter   *fixedWindowLimiter
}

// NewService constructs a configured classroom Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("classroom: Pool and Bridge are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	rc, err := river.NewClient(riverpgxv5.New(nil), &river.Config{})
	if err != nil {
		return nil, fmt.Errorf("classroom: init insert-only river client: %w", err)
	}
	pc, err := newPDFClient(deps.PyToolsURL, deps.PyToolsUDS)
	if err != nil {
		return nil, fmt.Errorf("classroom: init pdf client: %w", err)
	}
	return &Service{
		pool:              deps.Pool,
		q:                 sqlcgen.New(deps.Pool),
		store:             deps.Store,
		bridge:            deps.Bridge,
		riverClient:       rc,
		pdfClient:         pc,
		logger:            logger,
		nowFn:             nowFn,
		joinIPFailLimiter: newFixedWindowLimiter(30, time.Minute, nowFn),
		joinUserLimiter:   newFixedWindowLimiter(8, time.Minute, nowFn),
	}, nil
}

// RegisterRoutes mounts all 30 M3-C routes (+ 6 HEAD media routes = 36 chi registrations) onto /api.
func (s *Service) RegisterRoutes(api chi.Router) {
	api.Get("/classes", s.bridge.Wrap(s.handleListClasses))
	api.Post("/classes", s.bridge.Wrap(s.handleCreateClass))
	api.Get("/classes/{id}/students", s.bridge.Wrap(s.handleListClassStudents))
	api.Post("/classes/{id}/students", s.bridge.Wrap(s.handleAddClassStudents))
	api.Delete("/classes/{id}/students/{studentId}", s.bridge.Wrap(s.handleRemoveClassStudent))
	api.Get("/classes/{id}/students/{studentId}/mistakes", s.bridge.Wrap(s.handleClassStudentMistakes))
	api.Get("/classes/{id}/students/{studentId}/mistakes/{resultId}/figure", s.bridge.Wrap(s.handleClassStudentMistakeFigure))
	api.Head("/classes/{id}/students/{studentId}/mistakes/{resultId}/figure", s.bridge.Wrap(s.handleClassStudentMistakeFigure))

	api.Get("/assignments", s.bridge.Wrap(s.handleListAssignments))
	api.Post("/assignments", s.bridge.Wrap(s.handleCreateAssignment))
	api.Get("/assignments/{id}", s.bridge.Wrap(s.handleGetAssignment))
	api.Patch("/assignments/{id}", s.bridge.Wrap(s.handlePatchAssignment))
	api.Delete("/assignments/{id}", s.bridge.Wrap(s.handleDeleteAssignment))
	api.Get("/assignments/{id}/attachments/{index}", s.bridge.Wrap(s.handleGetAssignmentAttachment))
	api.Head("/assignments/{id}/attachments/{index}", s.bridge.Wrap(s.handleGetAssignmentAttachment))
	api.Post("/assignments/{id}/grade", s.bridge.Wrap(s.handleGradeAssignment))
	api.Post("/assignments/{id}/return", s.bridge.Wrap(s.handleReturnAssignment))

	api.Post("/student/classes/join", s.bridge.Wrap(s.handleStudentJoinClass))
	api.Get("/student/classes", s.bridge.Wrap(s.handleStudentListClasses))
	api.Delete("/student/classes/{id}", s.bridge.Wrap(s.handleStudentLeaveClass))
	api.Get("/student/assignments", s.bridge.Wrap(s.handleStudentListAssignments))
	api.Get("/student/assignments/{id}", s.bridge.Wrap(s.handleStudentGetAssignment))
	api.Post("/student/assignments/{id}/submit", s.bridge.Wrap(s.handleStudentSubmitAssignment))
	api.Get("/student/assignments/{id}/files/{index}", s.bridge.Wrap(s.handleStudentGetSubmittedFile))
	api.Head("/student/assignments/{id}/files/{index}", s.bridge.Wrap(s.handleStudentGetSubmittedFile))
	api.Get("/student/assignments/{id}/results/{resultId}/figure", s.bridge.Wrap(s.handleStudentGetResultFigure))
	api.Head("/student/assignments/{id}/results/{resultId}/figure", s.bridge.Wrap(s.handleStudentGetResultFigure))
	api.Get("/student/assignments/{id}/pages/{page}", s.bridge.Wrap(s.handleStudentGetPage))
	api.Head("/student/assignments/{id}/pages/{page}", s.bridge.Wrap(s.handleStudentGetPage))
	api.Get("/student/assignments/{id}/export.pdf", s.bridge.Wrap(s.handleStudentExportPDF))
	api.Get("/student/mistakes", s.bridge.Wrap(s.handleStudentListMistakes))
	api.Get("/student/mistakes/{id}", s.bridge.Wrap(s.handleStudentGetMistake))
	api.Patch("/student/mistakes/{id}", s.bridge.Wrap(s.handleStudentPatchMistake))
	api.Post("/student/mistakes/{id}/corrections", s.bridge.Wrap(s.handleStudentAddCorrection))
	api.Get("/student/mistakes/{id}/corrections/{index}/image", s.bridge.Wrap(s.handleStudentGetCorrectionImage))
	api.Head("/student/mistakes/{id}/corrections/{index}/image", s.bridge.Wrap(s.handleStudentGetCorrectionImage))
}

func (s *Service) now() time.Time { return s.nowFn().UTC().Truncate(time.Millisecond) }

func formatTime(t time.Time) string { return t.UTC().Format(isoTimeMillis) }

func formatTimePtr(t *time.Time) *string {
	if t == nil {
		return nil
	}
	v := formatTime(*t)
	return &v
}

func checkOwner(actor Actor, ownerID string) error {
	if actor.Role != "admin" && actor.ID != ownerID {
		return errForbidden("没有权限")
	}
	return nil
}

func validateID(raw string) (string, error) {
	t := strings.TrimSpace(raw)
	if !validIDRe.MatchString(t) {
		return "", errBadRequest("数据校验失败")
	}
	return t, nil
}

func utf16Len(s string) (int, bool) {
	if !utf8.ValidString(s) || strings.ContainsRune(s, 0) {
		return 0, false
	}
	n := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		n += rl
	}
	return n, true
}

func validateSafeText(s string, minUnits, maxUnits int) bool {
	u, ok := utf16Len(s)
	return ok && u >= minUnits && u <= maxUnits
}

func buildContentDisposition(disposition, filename, asciiFallback string) string {
	safeFallback := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '"' || r == '\\' || r < 0x20 || r > 0x7e {
			return '_'
		}
		return r
	}, asciiFallback)
	safeFallback = strings.TrimSpace(safeFallback)
	if safeFallback == "" {
		safeFallback = "download"
	}
	var b strings.Builder
	for _, r := range filename {
		if r <= 0x1f || strings.ContainsRune(`/\:*?"<>|`, r) {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	runes := []rune(cleaned)
	if len(runes) > 120 {
		cleaned = string(runes[:120])
	}
	if cleaned == "" {
		cleaned = safeFallback
	}
	encoded := url.PathEscape(cleaned)
	encoded = strings.NewReplacer("!", "%21", "'", "%27", "(", "%28", ")", "%29", "*", "%2A").Replace(encoded)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, safeFallback, encoded)
}

func serveBinary(w http.ResponseWriter, r *http.Request, key, mimeType, cacheControl, disposition string, data []byte) error {
	etag := assets.ComputeETag(key, len(data))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if cacheControl != "" {
		w.Header().Set("Cache-Control", cacheControl)
	}
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("ETag", etag)
	if disposition != "" {
		w.Header().Set("Content-Disposition", disposition)
	}
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	_, _ = w.Write(data)
	return nil
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

func nonEmptyJSONArray(raw []byte) json.RawMessage {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return json.RawMessage("[]")
	}
	return json.RawMessage(t)
}
