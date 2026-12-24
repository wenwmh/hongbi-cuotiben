package extract

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	legacyUploadJSONBodyLimit int64 = 32 * 1024 * 1024
	recognizeImageMaxBytes    int   = 10 * 1024 * 1024
	interactiveAITimeout            = 180 * time.Second
)

// AuthFunc authenticates an HTTP request and returns the caller actor.
type AuthFunc func(r *http.Request) (assets.Actor, error)

// LimitFunc enforces a per-user rate limit, returning StatusError(429) when exceeded.
type LimitFunc func(userID string) error

// Deps groups dependencies required by the M2-A extract HTTP service.
type Deps struct {
	Pool           *pgxpool.Pool
	Box            *crypto.SecretBox
	Store          storage.Store
	PyTools        *pytools.Client
	Engine         *agent.ReActEngine
	RiverClient    *river.Client[pgx.Tx]
	Auth           AuthFunc
	TakeAILimit    LimitFunc
	TakeUploadLim  LimitFunc
	RecordAuxUsage func(ownerID string, meta agent.AIMeta)
	WorkDir        string
	Logger         *slog.Logger
}

// Service serves the M2-A synchronous AI HTTP routes (parse-docx, import-docx,
// recognize-question, and question/paper-question redraw-figure).
type Service struct {
	pool           *pgxpool.Pool
	q              *sqlcgen.Queries
	box            *crypto.SecretBox
	store          storage.Store
	py             *pytools.Client
	engine         *agent.ReActEngine
	riverClient    *river.Client[pgx.Tx]
	auth           AuthFunc
	takeAILimit    LimitFunc
	takeUploadLim  LimitFunc
	recordAuxUsage func(ownerID string, meta agent.AIMeta)
	workDir        string
	logger         *slog.Logger
	docxSem        chan struct{}
	docxLim        *assets.WindowLimiter
}

// NewService creates an extract HTTP service.
func NewService(d Deps) (*Service, error) {
	if d.Pool == nil {
		return nil, errors.New("extract service requires pgxpool")
	}
	if d.Store == nil {
		return nil, errors.New("extract service requires storage")
	}
	if d.Auth == nil {
		return nil, errors.New("extract service requires auth func")
	}
	engine := d.Engine
	if engine == nil {
		engine = agent.NewReActEngine(nil)
	}
	logger := d.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:           d.Pool,
		q:              sqlcgen.New(d.Pool),
		box:            d.Box,
		store:          d.Store,
		py:             d.PyTools,
		engine:         engine,
		riverClient:    d.RiverClient,
		auth:           d.Auth,
		takeAILimit:    d.TakeAILimit,
		takeUploadLim:  d.TakeUploadLim,
		recordAuxUsage: d.RecordAuxUsage,
		workDir:        d.WorkDir,
		logger:         logger,
		docxSem:        make(chan struct{}, 2),
		docxLim:        assets.NewWindowLimiter(30, time.Minute),
	}, nil
}

// MountRoutes registers ONLY the 5 M2-A synchronous AI routes onto the /api router.
func (s *Service) MountRoutes(api chi.Router) {
	api.Post("/tools/parse-docx", s.wrap(s.handleParseDocx))
	api.Post("/papers/import-docx", s.wrap(s.handleImportDocx))
	api.Post("/tools/recognize-question", s.wrap(s.handleRecognizeQuestion))
	api.Post("/questions/{id}/redraw-figure", s.wrap(s.handleRedrawPoolQuestion))
	api.Post("/papers/{id}/questions/{qid}/redraw-figure", s.wrap(s.handleRedrawPaperQuestion))
}

func (s *Service) wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			assets.WriteError(w, s.logger, mapProviderErrorToStatus(err))
		}
	}
}

func mapProviderErrorToStatus(err error) error {
	var pe *agent.ProviderError
	if !errors.As(err, &pe) {
		return err
	}
	status := http.StatusBadGateway
	switch {
	case pe.Status == http.StatusTooManyRequests || pe.Category == "rate_limit":
		status = http.StatusTooManyRequests
	case pe.LocalConfig:
		status = http.StatusBadRequest
	case pe.Status == http.StatusGatewayTimeout || pe.Category == "timeout":
		status = http.StatusGatewayTimeout
	}
	return &assets.StatusError{Status: status, Message: pe.Message}
}

func (s *Service) limitDocx(userID string) error {
	if s.docxLim == nil {
		return nil
	}
	if ok, retry := s.docxLim.Take(userID); !ok {
		return assets.ErrTooManyRequests("Word 解析过于频繁，请稍后重试", retry)
	}
	return nil
}

func (s *Service) acquireDocxSlot(ctx context.Context) (func(), error) {
	if s.docxSem == nil {
		return func() {}, nil
	}
	select {
	case s.docxSem <- struct{}{}:
		return func() { <-s.docxSem }, nil
	case <-ctx.Done():
		return nil, &assets.StatusError{Status: 499, Message: "客户端已取消请求"}
	}
}

func (s *Service) requireTeacher(r *http.Request) (assets.Actor, error) {
	actor, err := s.auth(r)
	if err != nil {
		return assets.Actor{}, err
	}
	if actor.Role != "admin" && actor.Role != "teacher" {
		return assets.Actor{}, assets.ErrForbidden("没有权限")
	}
	return actor, nil
}

func requireOwnerOrAdmin(actor assets.Actor, ownerID string) error {
	if actor.ID != ownerID && actor.Role != "admin" {
		return assets.ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) limitAI(userID string) error {
	if s.takeAILimit != nil {
		return s.takeAILimit(userID)
	}
	return nil
}

func (s *Service) limitUpload(userID string) error {
	if s.takeUploadLim != nil {
		return s.takeUploadLim(userID)
	}
	return nil
}

func assertNotAborted(reqCtx, opCtx context.Context, timeoutMsg string) error {
	if reqCtx.Err() != nil {
		return &assets.StatusError{Status: 499, Message: "客户端已取消请求"}
	}
	if opCtx.Err() != nil {
		if errors.Is(opCtx.Err(), context.DeadlineExceeded) {
			return &assets.StatusError{Status: http.StatusGatewayTimeout, Message: timeoutMsg}
		}
		return &assets.StatusError{Status: 499, Message: "客户端已取消请求"}
	}
	return nil
}

type paperView struct {
	ID               string               `json:"id"`
	OwnerID          string               `json:"ownerId"`
	Title            string               `json:"title"`
	Subject          string               `json:"subject"`
	SourceFiles      []figures.SourceFile `json:"sourceFiles"`
	AnswerFiles      []figures.SourceFile `json:"answerFiles"`
	PageCount        int32                `json:"pageCount"`
	Status           string               `json:"status"`
	ProgressText     string               `json:"progressText"`
	Error            *string              `json:"error"`
	FullLatex        string               `json:"fullLatex"`
	PromptTemplateID *string              `json:"promptTemplateId"`
	SourceKind       string               `json:"sourceKind"`
	CreatedAt        string               `json:"createdAt"`
	UpdatedAt        string               `json:"updatedAt"`
}

func toPaperView(p sqlcgen.Paper, fullLatex string) paperView {
	var sf, af []figures.SourceFile
	_ = json.Unmarshal(p.SourceFiles, &sf)
	_ = json.Unmarshal(p.AnswerFiles, &af)
	if sf == nil {
		sf = []figures.SourceFile{}
	}
	if af == nil {
		af = []figures.SourceFile{}
	}
	return paperView{
		ID: p.ID, OwnerID: p.OwnerID, Title: p.Title, Subject: p.Subject,
		SourceFiles: sf, AnswerFiles: af, PageCount: p.PageCount, Status: p.Status,
		ProgressText: p.ProgressText, Error: p.Error, FullLatex: fullLatex,
		PromptTemplateID: p.PromptTemplateID, SourceKind: p.SourceKind,
		CreatedAt: assets.FormatTime(p.CreatedAt), UpdatedAt: assets.FormatTime(p.UpdatedAt),
	}
}

func rawJSONOrEmptyArray(raw []byte) json.RawMessage {
	if len(strings.TrimSpace(string(raw))) == 0 || string(raw) == "null" {
		return json.RawMessage("[]")
	}
	return json.RawMessage(raw)
}

func rawJSONOrNil(raw []byte) json.RawMessage {
	if len(strings.TrimSpace(string(raw))) == 0 || string(raw) == "null" {
		return nil
	}
	return json.RawMessage(raw)
}
