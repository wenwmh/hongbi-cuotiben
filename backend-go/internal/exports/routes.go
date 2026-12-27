package exports

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

const (
	defaultExportRatePerMin = 40
	maxExportJSONBodyBytes  = 1 << 20 // 1 MiB
	maxWorksheetIDs         = 200
)

// Authenticator validates the hongbi_session cookie and resolves the Actor.
type Authenticator interface {
	Authenticate(r *http.Request) (Actor, error)
}

// Deps configures the unified streaming export HTTP module.
type Deps struct {
	Pool                *pgxpool.Pool
	Store               AssetStore
	Transcoder          Transcoder
	Auth                Authenticator
	Logger              *slog.Logger
	NowFunc             func() time.Time
	RateLimit           int
	SpoolDir            string
	MaxBundleBytes      int64
	MaxConcurrentSpools int
	MaxPerUserSpools    int
	MaxSpoolTotalBytes  int64
	SpoolWaitTimeout    time.Duration
}

// Handler serves all unified paper, worksheet, batch-mistake, and student-mistake export routes.
type Handler struct {
	pool           *pgxpool.Pool
	queries        *sqlcgen.Queries
	store          AssetStore
	transcoder     Transcoder
	auth           Authenticator
	logger         *slog.Logger
	nowFn          func() time.Time
	limiter        *exportWindowLimiter
	spool          *spoolManager
	maxBundleBytes int64
}

// MountRoutes attaches all Milestone 1 Track C export routes onto r (expected to be the /api router).
func MountRoutes(r chi.Router, deps Deps) *Handler {
	rate := deps.RateLimit
	if rate <= 0 {
		rate = defaultExportRatePerMin
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	transcoder := deps.Transcoder
	if transcoder == nil {
		transcoder = DefaultTranscoder{}
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	maxBundle := deps.MaxBundleBytes
	if maxBundle <= 0 {
		maxBundle = MaxBundleBytes
	}
	h := &Handler{pool: deps.Pool,
		queries:    sqlcgen.New(deps.Pool),
		store:      deps.Store,
		transcoder: transcoder,
		auth:       deps.Auth,
		logger:     logger,
		nowFn:      nowFn,
		limiter:    newExportWindowLimiter(rate, time.Minute),
		spool: newSpoolManager(spoolConfig{
			dir:            deps.SpoolDir,
			maxBundleBytes: maxBundle,
			maxConcurrent:  deps.MaxConcurrentSpools,
			maxPerUser:     deps.MaxPerUserSpools,
			maxTotalBytes:  deps.MaxSpoolTotalBytes,
			waitTimeout:    deps.SpoolWaitTimeout,
		}),
		maxBundleBytes: maxBundle,
	}

	r.Get("/papers/{id}/export-preflight", h.wrap(h.handlePaperPreflight))
	r.Get("/papers/{id}/export", h.wrap(h.handlePaperExport))
	r.Post("/exports/worksheet", h.wrap(h.handleWorksheetExport))
	r.Get("/batches/{id}/export-mistakes.zip", h.wrap(h.handleBatchMistakesZip))
	r.Head("/student/mistakes/export", h.wrap(h.handleStudentMistakesExport))
	r.Get("/student/mistakes/export", h.wrap(h.handleStudentMistakesExport))
	r.Post("/student/mistakes/export", h.wrap(h.handleStudentMistakesExport))

	return h
}

func (h *Handler) wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			writeExportError(w, h.logger, err)
		}
	}
}

func (h *Handler) requireTeacher(r *http.Request) (Actor, error) {
	actor, err := h.auth.Authenticate(r)
	if err != nil {
		return Actor{}, err
	}
	if actor.Role != "teacher" && actor.Role != "admin" {
		return Actor{}, errForbidden("没有权限")
	}
	return actor, nil
}

func (h *Handler) requireStudent(r *http.Request) (Actor, error) {
	actor, err := h.auth.Authenticate(r)
	if err != nil {
		return Actor{}, err
	}
	if actor.Role != "student" {
		return Actor{}, errForbidden("没有权限")
	}
	return actor, nil
}

func (h *Handler) limitExport(userID string) error {
	allowed, retrySec := h.limiter.Take("export:" + userID)
	if !allowed {
		return errTooManyRequests("导出请求过于频繁，请稍后重试", retrySec)
	}
	return nil
}

func (h *Handler) handlePaperPreflight(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := h.limitExport(actor.ID); err != nil {
		return err
	}
	paperID, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}

	lp, err := LoadPaperDocument(r.Context(), h.queries, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, lp.Paper.OwnerID); err != nil {
		return err
	}

	var targetIDs []string
	for _, q := range lp.Doc.Questions {
		if q.ID != "" {
			targetIDs = append(targetIDs, q.ID)
		}
		if q.QuestionID != "" {
			targetIDs = append(targetIDs, q.QuestionID)
		}
	}
	var regions []sqlcgen.SpatialRegion
	if len(targetIDs) > 0 {
		regions, err = h.queries.ListPaperSpatialRegions(r.Context(), sqlcgen.ListPaperSpatialRegionsParams{
			OwnerID: lp.Paper.ID,
			Column2: uniqueStrings(targetIDs),
		})
		if err != nil {
			return err
		}
	}

	res := InspectPaperPreflight(r.Context(), h.store, lp.Paper.ID, lp.Paper.Title, lp.Doc.Questions, regions)
	writeExportJSON(w, http.StatusOK, res)
	return nil
}

func (h *Handler) handlePaperExport(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := h.limitExport(actor.ID); err != nil {
		return err
	}
	paperID, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}

	format, err := normalizeExportFormat(r.URL.Query().Get("format"), "tex", true)
	if err != nil {
		return err
	}
	showAnswers, err := parseBoolQuery(r, "showAnswers", "includeAnswers", true)
	if err != nil {
		return err
	}
	includeAnalysis, err := parseBoolQuery(r, "includeAnalysis", "", showAnswers)
	if err != nil {
		return err
	}

	lp, err := LoadPaperDocument(r.Context(), h.queries, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, lp.Paper.OwnerID); err != nil {
		return err
	}

	for _, q := range lp.Doc.Questions {
		if msg := q.vectorProblem(); msg != "" {
			return errConflict(msg)
		}
	}
	if format == "json" {
		w.Header().Set("Content-Disposition", ContentDispositionAttachment(lp.Paper.Title+".json", "paper.json"))
		writeExportJSON(w, http.StatusOK, BuildPaperExportJSON(lp, showAnswers))
		return nil
	}

	return h.streamSingleDocument(w, r, actor.ID, lp.Doc, format, "paper", lp.Paper.Title, RenderOptions{
		ShowAnswers:        showAnswers,
		IncludeAnalysis:    showAnswers && includeAnalysis,
		IncludeAnswerSpace: true,
	})
}

func (h *Handler) handleWorksheetExport(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := h.limitExport(actor.ID); err != nil {
		return err
	}
	var req WorksheetRequest
	if err := decodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	sources := 0
	if len(req.MistakeIDs) > 0 {
		sources++
	}
	if len(req.QuestionResultIDs) > 0 {
		sources++
	}
	if len(req.QuestionIDs) > 0 {
		sources++
	}
	if sources != 1 {
		return errBadRequest("请提供且仅提供一种非空题目来源（mistakeIds / questionResultIds / questionIds）")
	}
	if len(req.MistakeIDs) > maxWorksheetIDs || len(req.QuestionResultIDs) > maxWorksheetIDs || len(req.QuestionIDs) > maxWorksheetIDs {
		return errBadRequest(fmt.Sprintf("单次最多导出 %d 道题目", maxWorksheetIDs))
	}
	for _, list := range [][]string{req.MistakeIDs, req.QuestionResultIDs, req.QuestionIDs} {
		for _, id := range list {
			if _, err := validateIDParam(id); err != nil {
				return err
			}
		}
	}
	if len([]rune(strings.TrimSpace(req.Title))) > 160 {
		return errBadRequest("标题长度不能超过 160 个字符")
	}
	format, err := normalizeExportFormat(req.Format, "tex_zip", false)
	if err != nil {
		return err
	}
	includeAnswers := true
	if req.IncludeAnswers != nil {
		includeAnswers = *req.IncludeAnswers
	}
	includeAnalysis := includeAnswers
	if req.IncludeAnalysis != nil {
		includeAnalysis = includeAnswers && *req.IncludeAnalysis
	}
	includeWrong := includeAnswers
	if req.IncludeStudentWrong != nil {
		includeWrong = includeAnswers && *req.IncludeStudentWrong
	}

	doc, err := LoadWorksheetDocument(r.Context(), h.queries, actor, req, includeAnswers, includeAnalysis, includeWrong)
	if err != nil {
		return err
	}
	return h.streamSingleDocument(w, r, actor.ID, doc, format, "worksheet", doc.Title, RenderOptions{
		ShowAnswers:         includeAnswers,
		IncludeAnalysis:     includeAnalysis,
		IncludeAnswerSpace:  true,
		IncludeStudentWrong: includeWrong,
	})
}

func normalizeExportFormat(raw, def string, allowJSON bool) (string, error) {
	f := strings.ToLower(strings.TrimSpace(raw))
	if f == "" {
		f = def
	}
	switch f {
	case "tex", "latex":
		return "tex", nil
	case "md", "markdown":
		return "md", nil
	case "html":
		return "html", nil
	case "tex_zip":
		return "tex_zip", nil
	case "md_zip":
		return "md_zip", nil
	case "json":
		if allowJSON {
			return "json", nil
		}
	}
	return "", errBadRequest("不支持的导出格式")
}

func parseBoolQuery(r *http.Request, primary, alias string, def bool) (bool, error) {
	v := strings.TrimSpace(r.URL.Query().Get(primary))
	if v == "" && alias != "" {
		v = strings.TrimSpace(r.URL.Query().Get(alias))
	}
	if v == "" {
		return def, nil
	}
	return parseStrictBool(v)
}

func parseStrictBool(v string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "true", "1":
		return true, nil
	case "false", "0":
		return false, nil
	default:
		return false, errBadRequest("布尔参数格式无效")
	}
}

func validateIDParam(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 128 || strings.ContainsAny(s, " \t\r\n/\\") {
		return "", errBadRequest("无效的记录标识")
	}
	return s, nil
}

func decodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	if r.Body == nil {
		return errBadRequest("请求体不能为空")
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxExportJSONBodyBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return errPayloadTooLarge("请求体大小超出限制")
		}
		return errBadRequest("请求体读取失败")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errBadRequest("请求体 JSON 格式无效")
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errBadRequest("请求体 JSON 格式无效")
	}
	return nil
}
