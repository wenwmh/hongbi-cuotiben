package figures

import (
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// AuthFunc authenticates an HTTP request and returns the current Actor.
type AuthFunc func(r *http.Request) (assets.Actor, error)

// Deps groups dependencies for the figures & spatial provenance HTTP module.
type Deps struct {
	Pool    *pgxpool.Pool
	Store   storage.Store
	PyTools *pytools.Client
	Auth    AuthFunc
	DataDir string
	WorkDir string
	Logger  *slog.Logger
}

// Service implements stem/option figure three-role reads, recrop/clear sync, and 0015 spatial provenance.
type Service struct {
	pool        *pgxpool.Pool
	q           *sqlcgen.Queries
	store       storage.Store
	py          *pytools.Client
	auth        AuthFunc
	dataDir     string
	workDir     string
	logger      *slog.Logger
	cropLimiter *assets.WindowLimiter
}

// NewService constructs a configured figures Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Store == nil || deps.Auth == nil {
		return nil, errors.New("figures: Pool, Store, and Auth are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:        deps.Pool,
		q:           sqlcgen.New(deps.Pool),
		store:       deps.Store,
		py:          deps.PyTools,
		auth:        deps.Auth,
		dataDir:     strings.TrimSpace(deps.DataDir),
		workDir:     strings.TrimSpace(deps.WorkDir),
		logger:      logger,
		cropLimiter: assets.NewWindowLimiter(120, time.Minute),
	}, nil
}

// MountRoutes attaches all figure read/recrop/clear & spatial provenance routes onto an /api chi.Router.
func (s *Service) MountRoutes(r chi.Router) {
	// Stem & option figure reads (aligned with legacy Node API role boundaries)
	r.Get("/questions/{id}/figure", s.wrap(s.handleGetQuestionFigure))
	r.Get("/questions/{id}/options/{optionKey}/figure", s.wrap(s.handleGetQuestionOptionFigure))
	r.Get("/papers/{id}/questions/{qid}/figure", s.wrap(s.handleGetPaperQuestionFigure))
	r.Get("/papers/{paperId}/questions/{qid}/options/{optionKey}/figure", s.wrap(s.handleGetPaperQuestionOptionFigure))
	r.Get("/student/mistakes/{id}/figure", s.wrap(s.handleGetStudentMistakeFigure))
	r.Get("/mistakes/{id}/figure", s.wrap(s.handleGetMistakeFigure))
	r.Get("/papers/{id}/pages/{page}", s.wrap(s.handleGetPaperPage))

	// Stem & option figure recrop / clear (transactional sync + 0015 spatial_regions + quality audit)
	r.Post("/papers/{id}/questions/{qid}/recrop-figure", s.wrap(s.handleRecropPaperQuestionFigure))
	r.Post("/questions/{id}/recrop-figure", s.wrap(s.handleRecropPoolQuestionFigure))
	r.Delete("/papers/{paperId}/questions/{qid}/figure", s.wrap(s.handleDeletePaperQuestionStemFigure))
	r.Post("/papers/{paperId}/questions/{qid}/options/{optionKey}/recrop-figure", s.wrap(s.handleRecropOptionFigure))
	r.Delete("/papers/{paperId}/questions/{qid}/options/{optionKey}/figure", s.wrap(s.handleDeleteOptionFigure))

	// Spatial provenance queries (Issue #83)
	r.Get("/papers/{id}/spatial-regions", s.wrap(s.handleGetPaperSpatialRegions))
	r.Get("/papers/{id}/questions/{qid}/spatial-provenance", s.wrap(s.handleGetPaperQuestionSpatialProvenance))
	r.Get("/questions/{id}/spatial-provenance", s.wrap(s.handleGetPoolQuestionSpatialProvenance))
}

func (s *Service) wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			assets.WriteError(w, s.logger, err)
		}
	}
}

func (s *Service) serveFigureKey(w http.ResponseWriter, r *http.Request, key, missingMsg string) error {
	if strings.TrimSpace(key) == "" {
		return assets.ErrNotFound(missingMsg)
	}
	data, err := s.store.Get(r.Context(), key, maxFigureCropBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return assets.ErrNotFound(missingMsg)
		}
		return err
	}
	etag := assets.ComputeETag(key, len(data))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("ETag", etag)
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.Header().Set("Content-Type", assets.DetectServingMime(data))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return nil
}

func (s *Service) handleGetQuestionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	q, err := s.q.GetQuestionByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := s.authorizeQuestionRead(r.Context(), actor, q); err != nil {
		return err
	}
	if derefTrim(q.FigureImageKey) == "" {
		return assets.ErrNotFound("该题目没有原图配图")
	}
	return s.serveFigureKey(w, r, *q.FigureImageKey, "原图配图不存在")
}

func vectorPart(raw []byte, partID string) bool {
	if partID != "" {
		for _, part := range parseParts(raw) {
			if part.ID == partID {
				return figurepolicy.VectorOnly(part.FigureKind)
			}
		}
	}
	return false
}

func (s *Service) handleGetQuestionOptionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	optKey, err := validateOptionKeyParam(chi.URLParam(r, "optionKey"))
	if err != nil {
		return err
	}
	q, err := s.q.GetQuestionByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := s.authorizeQuestionRead(r.Context(), actor, q); err != nil {
		return err
	}
	partID := strings.TrimSpace(r.URL.Query().Get("partId"))
	if actor.Role == "student" && vectorPart(q.Parts, partID) {
		return assets.ErrForbidden("数理原图仅供教师核对")
	}
	figKey := findOptionFigureKey(q.StructuredOptions, q.Parts, optKey, partID)
	if figKey == "" {
		return assets.ErrNotFound("该选项没有独立配图")
	}
	return s.serveFigureKey(w, r, figKey, "选项配图不存在")
}

// handleGetPaperQuestionFigure aligns with apps/api/src/papers.ts:2049 (teacher/admin only).
func (s *Service) handleGetPaperQuestionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), chi.URLParam(r, "qid"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("题目不存在")
		}
		return err
	}
	if pq.PaperID != paper.ID {
		return assets.ErrNotFound("题目不存在")
	}
	partID := strings.TrimSpace(r.URL.Query().Get("partId"))
	stemKey := func(main *string, parts []byte) string {
		if partID == "" {
			return derefTrim(main)
		}
		for _, part := range parseParts(parts) {
			if part.ID == partID {
				return derefTrim(part.FigureImageKey)
			}
		}
		return ""
	}
	figKey := stemKey(pq.FigureImageKey, pq.Parts)
	if figKey == "" && pq.QuestionID != "" {
		if poolQ, qErr := s.q.GetQuestionByID(r.Context(), pq.QuestionID); qErr == nil && poolQ.OwnerID == paper.OwnerID {
			figKey = stemKey(poolQ.FigureImageKey, poolQ.Parts)
		}
	}
	if figKey == "" {
		return assets.ErrNotFound("该题目没有原图配图")
	}
	return s.serveFigureKey(w, r, figKey, "原图配图不存在")
}

// handleGetPaperQuestionOptionFigure enforces strict three-role slot-scoped access (option-figures.ts:425).
func (s *Service) handleGetPaperQuestionOptionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	optKey, err := validateOptionKeyParam(chi.URLParam(r, "optionKey"))
	if err != nil {
		return err
	}
	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "paperId"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), chi.URLParam(r, "qid"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("题目不存在")
		}
		return err
	}
	if pq.PaperID != paper.ID {
		return assets.ErrNotFound("题目不存在")
	}
	if err := s.authorizePaperQuestionRead(r.Context(), actor, paper.OwnerID, pq); err != nil {
		return err
	}
	partID := strings.TrimSpace(r.URL.Query().Get("partId"))
	if actor.Role == "student" && vectorPart(pq.Parts, partID) {
		return assets.ErrForbidden("数理原图仅供教师核对")
	}
	figKey := findOptionFigureKey(pq.StructuredOptions, pq.Parts, optKey, partID)
	if figKey == "" && pq.QuestionID != "" {
		if poolQ, qErr := s.q.GetQuestionByID(r.Context(), pq.QuestionID); qErr == nil && poolQ.OwnerID == paper.OwnerID {
			figKey = findOptionFigureKey(poolQ.StructuredOptions, poolQ.Parts, optKey, partID)
		}
	}
	if figKey == "" {
		return assets.ErrNotFound("该选项没有独立配图")
	}
	return s.serveFigureKey(w, r, figKey, "选项配图不存在")
}

func (s *Service) handleGetStudentMistakeFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if actor.Role != "student" {
		return assets.ErrForbidden("没有权限")
	}
	figKey, err := s.resolveStudentMistakeFigureKey(r.Context(), actor.ID, chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	if figKey == "" {
		return assets.ErrNotFound("该错题没有原图配图")
	}
	return s.serveFigureKey(w, r, figKey, "原图配图不存在")
}

// handleGetMistakeFigure aligns with apps/api/src/mistakes.ts:1475 (teacher/admin only + historicalMistake).
func (s *Service) handleGetMistakeFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	figKey, err := s.resolveTeacherMistakeFigureKey(r.Context(), actor, chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	if figKey == "" {
		return assets.ErrNotFound("该错题没有原图配图")
	}
	return s.serveFigureKey(w, r, figKey, "原图配图不存在")
}

func (s *Service) handleGetPaperPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	pageNum, err := strconv.Atoi(chi.URLParam(r, "page"))
	if err != nil || pageNum < 1 || pageNum > 200 {
		return assets.ErrBadRequest("页码无效")
	}
	resolution := strings.TrimSpace(r.URL.Query().Get("resolution"))
	if resolution == "" {
		resolution = "preview"
	}
	if resolution != "preview" && resolution != "full" {
		return assets.ErrBadRequest("分辨率参数无效")
	}

	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	if paper.PageCount <= 0 || int32(pageNum) > paper.PageCount {
		return assets.ErrNotFound("页码不存在")
	}
	pageRes, err := s.loadOrRenderPaperPage(r.Context(), paper, pageNum, resolution)
	if err != nil {
		return err
	}
	etag := assets.ComputeETag(pageRes.Key, len(pageRes.Bytes))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("ETag", etag)
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.Header().Set("Content-Type", assets.DetectServingMime(pageRes.Bytes))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pageRes.Bytes)
	return nil
}
