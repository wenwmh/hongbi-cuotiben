package grader

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/jpeg"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"golang.org/x/image/draw"
)

const (
	LegacyUploadJSONBodyLimit int64 = 72 * 1024 * 1024
	ImageJSONBodyLimit        int64 = 24 * 1024 * 1024
	HintMaxImageBytes               = 4_000_000
	HintMaxTotalImageBytes          = 10_000_000
	CorrectionImageMaxBytes         = 8 * 1024 * 1024
	HintTimeout                     = 90 * time.Second
	CorrectionCheckTimeout          = 90 * time.Second
	ImageSearchTimeout              = 60 * time.Second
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
func errTooMany(msg string, retryAfter int) error {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg, RetryAfterSec: retryAfter}
}
func errBadGateway(msg string) error {
	return &StatusError{Status: http.StatusBadGateway, Message: msg}
}
func errTimeout(msg string) error {
	return &StatusError{Status: http.StatusGatewayTimeout, Message: msg}
}
func errClientClosed(msg string) error {
	return &StatusError{Status: 499, Message: msg}
}

// Bridge adapts httpx auth, decoding, rate limiting, and aux usage tracking.
type Bridge interface {
	RequireTeacher(r *http.Request) (Actor, error)
	RequireStudent(r *http.Request) (Actor, error)
	TakeAILimit(userID string) error
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
	RecordAuxUsage(ownerID string, meta agent.AIMeta)
}

// ServiceDeps configures the M3-A synchronous AI & mistake intelligence HTTP service.
type ServiceDeps struct {
	Pool          *pgxpool.Pool
	Box           *crypto.SecretBox
	Store         storage.Store
	PyTools       *pytools.Client
	Engine        *agent.ReActEngine
	Gateway       *agent.ModelGateway
	Bridge        Bridge
	Logger        *slog.Logger
	NowFunc       func() time.Time
	AskOverride   AskFunc
	HintTimeout   time.Duration
	CheckTimeout  time.Duration
	SearchTimeout time.Duration
}

// Service implements all 10 M3-A synchronous AI / mistake intelligence routes.
type Service struct {
	pool          *pgxpool.Pool
	q             *sqlcgen.Queries
	box           *crypto.SecretBox
	store         storage.Store
	py            *pytools.Client
	engine        *agent.ReActEngine
	gw            *agent.ModelGateway
	bridge        Bridge
	logger        *slog.Logger
	nowFn         func() time.Time
	askOverride   AskFunc
	hintTimeout   time.Duration
	checkTimeout  time.Duration
	searchTimeout time.Duration

	hintMu      sync.Mutex
	activeHints map[string]int
}

func NewService(deps ServiceDeps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("grader service: Pool and Bridge are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	eng := deps.Engine
	if eng == nil {
		eng = agent.NewReActEngine(deps.Gateway)
	}
	gw := deps.Gateway
	if gw == nil && eng != nil {
		gw = eng.Gateway
	}
	ht := deps.HintTimeout
	if ht <= 0 {
		ht = HintTimeout
	}
	ct := deps.CheckTimeout
	if ct <= 0 {
		ct = CorrectionCheckTimeout
	}
	st := deps.SearchTimeout
	if st <= 0 {
		st = ImageSearchTimeout
	}
	return &Service{
		pool: deps.Pool, q: sqlcgen.New(deps.Pool), box: deps.Box, store: deps.Store, py: deps.PyTools,
		engine: eng, gw: gw, bridge: deps.Bridge, logger: logger, nowFn: nowFn,
		askOverride: deps.AskOverride, hintTimeout: ht, checkTimeout: ct, searchTimeout: st,
		activeHints: make(map[string]int),
	}, nil
}

// MountRoutes registers the 10 M3-A routes on /api.
func (s *Service) MountRoutes(api chi.Router) {
	api.Post("/tools/sort-pages", s.bridge.Wrap(s.handleSortPages))
	api.Post("/batches/{id}/summary", s.bridge.Wrap(s.handleBatchSummary))
	api.Post("/mistakes/search", s.bridge.Wrap(s.handleMistakesSearch))
	api.Post("/mistakes/search-by-image", s.bridge.Wrap(s.handleMistakesSearchByImage))
	api.Post("/mistakes/{id}/index", s.bridge.Wrap(s.handleMistakeIndex))
	api.Post("/mistakes/{id}/corrections/check", s.bridge.Wrap(s.handleTeacherCorrectionCheck))
	api.Post("/mistakes/{id}/hint", s.bridge.Wrap(s.handleMistakeHint))
	api.Post("/mistakes/{id}/similar", s.bridge.Wrap(s.handleMistakeSimilar))
	api.Post("/student/mistakes/search-by-image", s.bridge.Wrap(s.handleStudentMistakesSearchByImage))
	api.Post("/student/mistakes/{id}/corrections/check", s.bridge.Wrap(s.handleStudentCorrectionCheck))
}

func (s *Service) now() time.Time { return s.nowFn().UTC().Truncate(time.Millisecond) }

func validateIDParam(raw string) (string, error) {
	t := strings.TrimSpace(raw)
	if !validIDRe.MatchString(t) {
		return "", errBadRequest("数据校验失败")
	}
	return t, nil
}

func checkOwner(actor Actor, ownerID string) error {
	if actor.Role != "admin" && actor.ID != ownerID {
		return errForbidden("没有权限")
	}
	return nil
}

func (s *Service) resolveTargetOwnerID(ctx context.Context, actor Actor, classID string) (string, error) {
	if classID == "" {
		return actor.ID, nil
	}
	cls, err := s.q.GetClassByID(ctx, classID)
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

func (s *Service) mapAIError(reqCtx, opCtx context.Context, err error, timeoutMsg string) error {
	if err == nil {
		return nil
	}
	if se, ok := IsStatusError(err); ok {
		return se
	}
	if errors.Is(err, ErrModelNotConfigured) {
		return errConflict(ErrModelNotConfigured.Error())
	}
	if reqCtx != nil && reqCtx.Err() != nil {
		return errClientClosed("客户端已取消请求")
	}
	if opCtx != nil && errors.Is(opCtx.Err(), context.DeadlineExceeded) {
		return errTimeout(timeoutMsg)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errTimeout(timeoutMsg)
	}
	if errors.Is(err, context.Canceled) {
		return errClientClosed("客户端已取消请求")
	}
	var pe *agent.ProviderError
	if errors.As(err, &pe) {
		switch {
		case pe.Status == 429:
			return errTooMany(pe.Message, 10)
		case pe.Status == 400:
			return errBadRequest(pe.Message)
		default:
			return errBadGateway(pe.Message)
		}
	}
	return errBadGateway("模型接口请求失败")
}

func detectAllowedRasterMime(buf []byte) string {
	if len(buf) >= 3 && buf[0] == 0xff && buf[1] == 0xd8 && buf[2] == 0xff {
		return "image/jpeg"
	}
	if len(buf) >= 8 && buf[0] == 0x89 && buf[1] == 0x50 && buf[2] == 0x4e && buf[3] == 0x47 &&
		buf[4] == 0x0d && buf[5] == 0x0a && buf[6] == 0x1a && buf[7] == 0x0a {
		return "image/png"
	}
	if len(buf) >= 12 && string(buf[:4]) == "RIFF" && string(buf[8:12]) == "WEBP" {
		return "image/webp"
	}
	return ""
}

func normalizeVisionImageJPEG(raw []byte, maxEdge, quality int) (string, error) {
	img, err := assets.DecodeImageBounded(raw, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels)
	if err != nil {
		return "", err
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return "", errors.New("empty image dimensions")
	}
	outImg := img
	if w > maxEdge || h > maxEdge {
		scale := float64(maxEdge) / float64(max(w, h))
		nw := max(1, int(math.Round(float64(w)*scale)))
		nh := max(1, int(math.Round(float64(h)*scale)))
		dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
		draw.BiLinear.Scale(dst, dst.Bounds(), img, b, draw.Over, nil)
		outImg = dst
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, outImg, &jpeg.Options{Quality: quality}); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(out.Bytes()), nil
}

func decodeBase64Strict(raw string) ([]byte, error) {
	cleaned := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, raw)
	if cleaned == "" || len(cleaned)%4 == 1 {
		return nil, errors.New("invalid base64")
	}
	return base64.StdEncoding.DecodeString(cleaned)
}

func formatVectorLiteral(vec []float32) string {
	return pgvector.NewVector(vec).String()
}

func (s *Service) withTx(ctx context.Context, fn func(tx pgx.Tx, q *sqlcgen.Queries) error) error {
	return runTxWithLockRetry(ctx, s.pool, fn)
}

func (s *Service) embedForOwner(ctx context.Context, ownerID, text string) ([]float32, string, error) {
	mode := "auto"
	if u, err := s.q.GetUserByID(ctx, ownerID); err == nil {
		mode = parseUserPrefs(u.Prefs).EmbeddingMode
	}
	if mode == "off" {
		return nil, "", errConflict("当前已关闭语义向量索引")
	}
	var cfg *agent.ModelConfig
	if mode != "local" && s.box != nil {
		if mc, err := ResolveModelConfig(ctx, s.q, s.box, ownerID, "", "embedding", true); err == nil && mc.EmbeddingModel != "" {
			cfg = mc
		}
	}
	if mode == "provider" && (cfg == nil || strings.TrimSpace(cfg.EmbeddingModel) == "") {
		return nil, "", errConflict("请先配置 Embedding 模型")
	}
	vec, space, err := agent.EmbedText(ctx, s.gw, s.py, cfg, mode, text)
	if err != nil && strings.Contains(err.Error(), "请先配置") {
		return nil, "", errConflict(err.Error())
	}
	return vec, space, err
}
