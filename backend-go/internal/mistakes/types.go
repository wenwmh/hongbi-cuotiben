package mistakes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	isoTimeMillis      = "2006-01-02T15:04:05.000Z"
	imageJSONBodyLimit = 24 * 1024 * 1024
)

var validIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

// Actor represents an authenticated user bridged from httpx.
type Actor struct {
	ID       string
	Username string
	Role     string
}

// StatusError carries an HTTP status code and user-facing Chinese error message.
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError unwraps a *StatusError.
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

// Bridge adapts httpx auth, decoding, rate limiting, and error responses.
type Bridge interface {
	RequireTeacher(r *http.Request) (Actor, error)
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

// Deps groups dependencies for the mistakes HTTP module.
type Deps struct {
	Pool    *pgxpool.Pool
	Store   storage.Store
	Bridge  Bridge
	Logger  *slog.Logger
	NowFunc func() time.Time
}

// Service implements teacher-side non-AI /api/mistakes* endpoints (M2-C).
type Service struct {
	pool   *pgxpool.Pool
	q      *sqlcgen.Queries
	store  storage.Store
	bridge Bridge
	logger *slog.Logger
	nowFn  func() time.Time
}

// NewService constructs a configured mistakes Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("mistakes: Pool and Bridge are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	return &Service{
		pool:   deps.Pool,
		q:      sqlcgen.New(deps.Pool),
		store:  deps.Store,
		bridge: deps.Bridge,
		logger: logger,
		nowFn:  nowFn,
	}, nil
}

// RegisterRoutes mounts all M2-C non-AI teacher mistake routes onto /api.
// Strictly avoids colliding with M1-B (GET /mistakes/{id}/figure) and M3 AI/search routes.
func (s *Service) RegisterRoutes(api chi.Router) {
	api.Get("/mistakes/overview", s.bridge.Wrap(s.handleOverview))
	api.Get("/mistakes", s.bridge.Wrap(s.handleListMistakes))
	api.Post("/mistakes", s.bridge.Wrap(s.handleCreateMistake))
	api.Post("/mistakes/bulk", s.bridge.Wrap(s.handleBulkMistakes))
	api.Get("/mistakes/{id}", s.bridge.Wrap(s.handleGetMistake))
	api.Patch("/mistakes/{id}", s.bridge.Wrap(s.handlePatchMistake))
	api.Delete("/mistakes/{id}", s.bridge.Wrap(s.handleDeleteMistake))
	api.Post("/mistakes/{id}/corrections", s.bridge.Wrap(s.handleAddCorrection))
	api.Get("/mistakes/{id}/corrections/{index}/image", s.bridge.Wrap(s.handleGetCorrectionImage))
	api.Head("/mistakes/{id}/corrections/{index}/image", s.bridge.Wrap(s.handleGetCorrectionImage))
}

func (s *Service) now() time.Time {
	return s.nowFn().UTC().Truncate(time.Millisecond)
}

func formatTime(t time.Time) string {
	return t.UTC().Format(isoTimeMillis)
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

func (s *Service) resolveTargetOwnerID(ctx context.Context, actor Actor, classID string) (string, error) {
	if classID == "" {
		return actor.ID, nil
	}
	cls, err := s.q.GetClassOwnerByID(ctx, classID)
	if err != nil {
		if db.IsNotFound(err) {
			return "", errNotFound("记录不存在")
		}
		return "", err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return "", err
	}
	return cls.OwnerID, nil
}

func (s *Service) autoLocalEmbedEnabled(ctx context.Context, ownerID string) bool {
	u, err := s.q.GetUserEmbeddingPrefs(ctx, ownerID)
	if err != nil || len(u.Prefs) == 0 {
		return true
	}
	var p struct {
		EmbeddingMode       string `json:"embeddingMode"`
		EmbeddingProviderID string `json:"embeddingProviderId"`
	}
	_ = json.Unmarshal(u.Prefs, &p)
	mode := p.EmbeddingMode
	if mode == "" {
		mode = "auto"
	}
	if mode == "off" || mode == "provider" {
		return false
	}
	if mode == "local" {
		return true
	}
	hasExt, err := s.q.HasExternalEmbeddingProvider(ctx, sqlcgen.HasExternalEmbeddingProviderParams{
		OwnerID: ownerID,
		Column2: p.EmbeddingProviderID,
	})
	if err != nil {
		return true
	}
	return !hasExt
}

// CorrectionEntry matches @hongbi/schema correction.
type CorrectionEntry struct {
	CreatedAt string          `json:"createdAt"`
	Answer    string          `json:"answer"`
	Note      *string         `json:"note,omitempty"`
	ImageKey  *string         `json:"imageKey,omitempty"`
	ImageMime *string         `json:"imageMime,omitempty"`
	AiReview  json.RawMessage `json:"aiReview,omitempty"`
}

// MistakeSource matches @hongbi/schema mistakeSource.
type MistakeSource struct {
	BatchID          string  `json:"batchId"`
	BatchTitle       string  `json:"batchTitle"`
	SubmissionID     string  `json:"submissionId"`
	SubmissionLabel  string  `json:"submissionLabel"`
	QuestionResultID string  `json:"questionResultId"`
	QuestionNo       string  `json:"questionNo"`
	Page             *int32  `json:"page"`
	ClassID          *string `json:"classId,omitempty"`
	ClassName        string  `json:"className,omitempty"`
	StudentID        *string `json:"studentId,omitempty"`
}

// MistakeMatchMeta matches @hongbi/schema mistakeMatchMeta.
type MistakeMatchMeta struct {
	Score        int      `json:"score"`
	Tier         string   `json:"tier"`
	Label        string   `json:"label"`
	Channels     []string `json:"channels"`
	MatchedTerms []string `json:"matchedTerms"`
	Reason       string   `json:"reason,omitempty"`
}

// MistakeView matches @hongbi/schema mistakeView (stripped of raw embedding).
type MistakeView struct {
	ID                string            `json:"id"`
	OwnerID           string            `json:"ownerId"`
	QuestionResultID  *string           `json:"questionResultId"`
	PaperQuestionID   *string           `json:"paperQuestionId"`
	QuestionID        *string           `json:"questionId"`
	Title             string            `json:"title"`
	StemLatex         string            `json:"stemLatex"`
	StudentWrongLatex string            `json:"studentWrongLatex"`
	AnalysisLatex     string            `json:"analysisLatex"`
	FigureSvg         *string           `json:"figureSvg"`
	FigureImageKey    *string           `json:"figureImageKey"`
	FigureMode        string            `json:"figureMode"`
	TopicIDs          []string          `json:"topicIds"`
	Favorite          bool              `json:"favorite"`
	Mastered          bool              `json:"mastered"`
	Corrections       []CorrectionEntry `json:"corrections"`
	SimilarItems      json.RawMessage   `json:"similarItems"`
	AttemptCount      int32             `json:"attemptCount"`
	HistoryResultIDs  []string          `json:"historyResultIds"`
	NormalizedText    string            `json:"normalizedText"`
	EmbeddingSpace    string            `json:"embeddingSpace"`
	HasEmbedding      bool              `json:"hasEmbedding"`
	CreatedAt         string            `json:"createdAt"`
	UpdatedAt         string            `json:"updatedAt"`
	Parts             json.RawMessage   `json:"parts"`
	OptionsJson       json.RawMessage   `json:"optionsJson"`
	StructuredOptions json.RawMessage   `json:"structuredOptions"`
	OptionLayout      string            `json:"optionLayout"`
	FigureKind        string            `json:"figureKind"`
	AnswerSource      string            `json:"answerSource"`
	AnswerSliceURL    *string           `json:"answerSliceUrl"`
	Source            *MistakeSource    `json:"source"`
	MatchMeta         *MistakeMatchMeta `json:"matchMeta,omitempty"`
}

// OverviewStudentOption matches MistakeOverview.students item.
type OverviewStudentOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// MistakeOverviewResponse matches GET /api/mistakes/overview.
type MistakeOverviewResponse struct {
	Total         int                     `json:"total"`
	HighFrequency int                     `json:"highFrequency"`
	Students      []OverviewStudentOption `json:"students"`
}

type mistakeRow struct {
	ID                string
	OwnerID           string
	QuestionResultID  *string
	PaperQuestionID   *string
	QuestionID        *string
	Title             string
	StemLatex         string
	StudentWrongLatex string
	AnalysisLatex     string
	FigureSvg         *string
	FigureImageKey    *string
	FigureMode        string
	TopicIds          []byte
	Favorite          bool
	Mastered          bool
	Corrections       []byte
	SimilarItems      []byte
	AttemptCount      int32
	HistoryResultIds  []byte
	NormalizedText    string
	HasEmbedding      bool
	EmbeddingSpace    string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func parseStringsJSON(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseCorrectionsJSON(raw []byte) []CorrectionEntry {
	if len(raw) == 0 {
		return []CorrectionEntry{}
	}
	var out []CorrectionEntry
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []CorrectionEntry{}
	}
	return out
}

func hasNonEmptyJSONArray(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return false
	}
	return len(bytes.TrimSpace(t[1:len(t)-1])) > 0
}

func nonEmptyJSONArray(raw []byte) json.RawMessage {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return json.RawMessage("[]")
	}
	return json.RawMessage(t)
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}
