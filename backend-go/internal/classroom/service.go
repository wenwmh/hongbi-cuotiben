package classroom

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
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
	validIDRe      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	validClassCode = regexp.MustCompile(`^\d{6}$`)
)

// Actor identifies the authenticated caller bridged from httpx.
type Actor struct {
	AuthVersion int32
	ID          string
	Username    string
	Role        string
	Prefs       json.RawMessage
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
func errServiceUnavailable(msg string) error {
	return &StatusError{Status: http.StatusServiceUnavailable, Message: msg, RetryAfterSec: 3}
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
	WorkDir              string
	Pool                 *pgxpool.Pool
	Store                storage.Store
	Box                  *crypto.SecretBox
	Engine               *agent.ReActEngine
	Bridge               Bridge
	PyToolsURL           string
	PyToolsUDS           string
	Logger               *slog.Logger
	NowFunc              func() time.Time
	UploadLimiter        *assets.UploadConcurrencyLimiter
	MultipartIdleTimeout time.Duration
	PDFMaxConcurrent     int
	OnInvalidateUndo     func(resultIDs []string)
	HintAskOverride      HintAskFunc
	BudgetConfig         *StudentAIBudgetConfig
	RecordAuxUsage       func(ownerID string, meta agent.AIMeta)
}

// Service implements Milestone 3-C classes, assignments, and student H5 portal routes.
type Service struct {
	pool                 *pgxpool.Pool
	q                    *sqlcgen.Queries
	store                storage.Store
	box                  *crypto.SecretBox
	engine               *agent.ReActEngine
	bridge               Bridge
	riverClient          *river.Client[pgx.Tx]
	pdfClient            *pdfClient
	logger               *slog.Logger
	nowFn                func() time.Time
	uploadLimiter        *assets.UploadConcurrencyLimiter
	multipartIdleTimeout time.Duration
	joinIPFailLimiter    *fixedWindowLimiter
	joinUserLimiter      *fixedWindowLimiter
	archiveLimiter       *fixedWindowLimiter
	archiveResumeLimiter *fixedWindowLimiter
	archiveSpool         *exports.ArchiveSpool
	pdfExportLimiter     *fixedWindowLimiter
	pdfFlights           *pdfFlightGroup
	hookMu               sync.RWMutex
	OnInvalidateUndo     func(resultIDs []string)
	hintAskOverride      HintAskFunc
	budgetCfgOverride    *StudentAIBudgetConfig
	recordAuxUsage       func(ownerID string, meta agent.AIMeta)
	hintMu               sync.Mutex
	activeHints          map[string]int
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
	pc, err := newPDFClient(deps.PyToolsURL, deps.PyToolsUDS, deps.PDFMaxConcurrent)
	if err != nil {
		return nil, fmt.Errorf("classroom: init pdf client: %w", err)
	}
	upLim := deps.UploadLimiter
	if upLim == nil {
		upLim = assets.NewUploadConcurrencyLimiter(10, 24, 15*time.Second)
	}
	idleTO := deps.MultipartIdleTimeout
	if idleTO <= 0 {
		idleTO = multipartIdleTimeout
	}
	return &Service{
		pool:                 deps.Pool,
		q:                    sqlcgen.New(deps.Pool),
		store:                deps.Store,
		box:                  deps.Box,
		engine:               deps.Engine,
		bridge:               deps.Bridge,
		riverClient:          rc,
		pdfClient:            pc,
		logger:               logger,
		nowFn:                nowFn,
		uploadLimiter:        upLim,
		multipartIdleTimeout: idleTO,
		joinIPFailLimiter:    newFixedWindowLimiter(30, time.Minute, nowFn),
		joinUserLimiter:      newFixedWindowLimiter(8, time.Minute, nowFn),
		archiveSpool:         exports.NewArchiveSpool(deps.WorkDir),
		archiveLimiter:       newFixedWindowLimiter(3, time.Minute, nowFn),
		archiveResumeLimiter: newFixedWindowLimiter(60, time.Minute, nowFn),
		pdfExportLimiter:     newFixedWindowLimiter(20, time.Minute, nowFn),
		pdfFlights:           newPDFFlightGroup(),
		OnInvalidateUndo:     deps.OnInvalidateUndo,
		hintAskOverride:      deps.HintAskOverride,
		budgetCfgOverride:    deps.BudgetConfig,
		recordAuxUsage:       deps.RecordAuxUsage,
		activeHints:          make(map[string]int),
	}, nil
}

// SetOnInvalidateUndo updates the optional undo-cache invalidation callback in a thread-safe manner.
func (s *Service) SetOnInvalidateUndo(fn func(resultIDs []string)) {
	s.hookMu.Lock()
	s.OnInvalidateUndo = fn
	s.hookMu.Unlock()
}

// SetUploadConfig overrides upload concurrency limiter or idle timeout (used for deterministic testing).
func (s *Service) SetUploadConfig(lim *assets.UploadConcurrencyLimiter, idleTimeout time.Duration) {
	s.hookMu.Lock()
	if lim != nil {
		s.uploadLimiter = lim
	}
	if idleTimeout > 0 {
		s.multipartIdleTimeout = idleTimeout
	}
	s.hookMu.Unlock()
}

func (s *Service) notifyInvalidateUndo(resultIDs []string) {
	ids := uniqueStrings(resultIDs)
	if len(ids) == 0 {
		return
	}
	s.hookMu.RLock()
	fn := s.OnInvalidateUndo
	s.hookMu.RUnlock()
	if fn != nil {
		fn(ids)
	}
}

func (s *Service) acquireUploadSlot(ctx context.Context, userID string) (func(), error) {
	s.hookMu.RLock()
	lim := s.uploadLimiter
	s.hookMu.RUnlock()
	if lim == nil {
		return func() {}, nil
	}
	rel, err := lim.Acquire(ctx, userID)
	if err != nil {
		var ase *assets.StatusError
		if errors.As(err, &ase) {
			retrySec := 0
			if ase.Status == http.StatusTooManyRequests || ase.Status == http.StatusServiceUnavailable {
				retrySec = 3
			}
			return nil, &StatusError{Status: ase.Status, Message: ase.Message, RetryAfterSec: retrySec}
		}
		return nil, err
	}
	return rel, nil
}

func (s *Service) currentMultipartIdleTimeout() time.Duration {
	s.hookMu.RLock()
	to := s.multipartIdleTimeout
	s.hookMu.RUnlock()
	if to <= 0 {
		return multipartIdleTimeout
	}
	return to
}

// SetStudentHintHooks configures optional AI gateway/ask/budget overrides for deterministic PG16 tests.
func (s *Service) SetStudentHintHooks(box *crypto.SecretBox, eng *agent.ReActEngine, askFn HintAskFunc, budget *StudentAIBudgetConfig) {
	s.hookMu.Lock()
	if box != nil {
		s.box = box
	}
	if eng != nil {
		s.engine = eng
	}
	s.hintAskOverride = askFn
	s.budgetCfgOverride = budget
	s.hookMu.Unlock()
}

// RegisterRoutes mounts all 33 M3-C routes (+ 6 HEAD media routes = 39 chi registrations) onto /api.
func (s *Service) RegisterRoutes(api chi.Router) {
	api.Get("/classes", s.bridge.Wrap(s.handleListClasses))
	api.Post("/classes", s.bridge.Wrap(s.handleCreateClass))
	api.Post("/classes/{id}/refresh-code", s.bridge.Wrap(s.handleRefreshClassCode))
	api.Get("/classes/{id}/students", s.bridge.Wrap(s.handleListClassStudents))
	api.Post("/classes/{id}/students", s.bridge.Wrap(s.handleAddClassStudents))
	api.Post("/classes/{id}/students/onboard", s.bridge.Wrap(s.handleOnboard))
	api.Post("/students/{id}/temporary-password", s.bridge.Wrap(s.handleResetTemporary))
	api.Post("/classes/{id}/students/bulk", s.bridge.Wrap(s.handleBulkAddClassStudents))
	api.Post("/classes/{id}/students/{sourceId}/merge", s.bridge.Wrap(s.handleMergeClassStudent))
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
	api.Get("/student/classes/{id}/feedback-archive.zip", s.bridge.Wrap(s.handleStudentFeedbackArchive))
	api.Get("/student/assignments/{id}/snapshot-figures/{index}", s.bridge.Wrap(s.handleStudentSnapshotFigure))
	api.Head("/student/assignments/{id}/snapshot-figures/{index}", s.bridge.Wrap(s.handleStudentSnapshotFigure))
	api.Get("/student/assignments/{id}/export.pdf", s.bridge.Wrap(s.handleStudentExportPDF))
	api.Get("/student/mistakes", s.bridge.Wrap(s.handleStudentListMistakes))
	api.Head("/student/mistakes", s.bridge.Wrap(s.handleStudentListMistakes))
	api.Get("/student/mistakes/{id}", s.bridge.Wrap(s.handleStudentGetMistake))
	api.Head("/student/mistakes/{id}", s.bridge.Wrap(s.handleStudentGetMistake))
	api.Patch("/student/mistakes/{id}", s.bridge.Wrap(s.handleStudentPatchMistake))
	api.Post("/student/mistakes/{id}/hint", s.bridge.Wrap(s.handleStudentMistakeHint))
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
