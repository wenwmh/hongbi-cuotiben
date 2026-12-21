package assets

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// AuthFunc authenticates an HTTP request and returns the current Actor.
type AuthFunc func(r *http.Request) (httpx.Actor, error)

// Deps groups dependencies required by the assets HTTP module.
type Deps struct {
	Pool    *pgxpool.Pool
	Store   storage.Store
	PyTools *pytools.Client
	Auth    AuthFunc
	DataDir string
	WorkDir string
	Logger  *slog.Logger
}

// Service implements /api/assets/* streaming upload, scanning/normalization, and authorized reads.
type Service struct {
	pool          *pgxpool.Pool
	q             *sqlcgen.Queries
	store         storage.Store
	py            *pytools.Client
	auth          AuthFunc
	dataDir       string
	workDir       string
	logger        *slog.Logger
	scanLimiter   *httpx.WindowLimiter
	uploadLimiter *httpx.WindowLimiter
	concurrency   *UploadConcurrencyLimiter
}

// NewService constructs a configured assets Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Store == nil || deps.Auth == nil {
		return nil, errors.New("assets: Pool, Store, and Auth are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:          deps.Pool,
		q:             sqlcgen.New(deps.Pool),
		store:         deps.Store,
		py:            deps.PyTools,
		auth:          deps.Auth,
		dataDir:       strings.TrimSpace(deps.DataDir),
		workDir:       strings.TrimSpace(deps.WorkDir),
		logger:        logger,
		scanLimiter:   httpx.NewWindowLimiter(60, time.Minute),
		uploadLimiter: httpx.NewWindowLimiter(120, time.Minute),
		concurrency:   NewUploadConcurrencyLimiter(10, 24, 15*time.Second),
	}, nil
}

// MountRoutes attaches /assets/* handlers onto an /api chi.Router.
func (s *Service) MountRoutes(r chi.Router) {
	r.Post("/assets/upload", s.wrap(s.handleUpload))
	r.Post("/assets/detect-corners", s.wrap(s.handleDetectCorners))
	r.Post("/assets/scan-image", s.wrap(s.handleScanImage))
	r.Get("/assets/*", s.wrap(s.handleGetAsset))
}

func (s *Service) wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, s.logger, err)
		}
	}
}

func (s *Service) handleUpload(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.uploadLimiter.Take(actor.ID); !ok {
		return httpx.ErrTooManyRequests("上传请求过于频繁，请稍后重试", retry)
	}
	release, err := s.concurrency.Acquire(r.Context())
	if err != nil {
		return err
	}
	defer release()

	result, err := StreamMultipartUpload(w, r, s.store, StreamUploadOptions{
		StoragePrefix: "uploads/" + actor.ID,
		AllowedFields: map[string]bool{"file": true, "files": true},
		MaxFiles:      MaxUploadFiles,
		MaxTotalBytes: MaxTotalUploadBytes,
	})
	if err != nil {
		return err
	}

	normalize := strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("normalize")), "true") ||
		strings.EqualFold(strings.TrimSpace(result.Fields["normalize"]), "true")
	if normalize && s.py != nil {
		for i := range result.Files {
			f := &result.Files[i]
			if f.Mime == "application/pdf" {
				continue
			}
			if normBytes, normMime, ok := s.normalizeUploadedImage(r.Context(), f.Key); ok {
				if err := s.store.Put(r.Context(), f.Key, normBytes); err == nil {
					result.TotalBytes += int64(len(normBytes)) - f.Bytes
					f.Bytes = int64(len(normBytes))
					f.Mime = normMime
				}
			}
		}
	}

	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"files":      result.Files,
		"totalBytes": result.TotalBytes,
	})
	return nil
}

// normalizeUploadedImage performs EXIF/CMYK->sRGB white-bg normalization preferring zero-copy /v2,
// gracefully falling back to TCP /image/scan when shared volume is unavailable.
func (s *Service) normalizeUploadedImage(ctx context.Context, key string) ([]byte, string, bool) {
	if s.workDir != "" && s.dataDir != "" {
		outRel := fmt.Sprintf("norm/%s.jpg", uuid.NewString())
		maxEdge := 2400
		quality := 90
		resp, err := s.py.ImageCropSlice(ctx, pytools.CropSliceRequest{
			Operation:    "transcode_for_latex",
			SourceKey:    key,
			SourceRoot:   "data",
			OutputRelKey: outRel,
			MaxEdge:      &maxEdge,
			OutputFormat: "jpeg",
			Quality:      &quality,
		})
		if err == nil && resp.OutputRelPath != "" {
			fullPath := filepath.Join(s.workDir, filepath.FromSlash(resp.OutputRelPath))
			defer func() { _ = os.Remove(fullPath) }()
			if data, rErr := os.ReadFile(fullPath); rErr == nil && len(data) > 0 {
				return data, resp.Mime, true
			}
		}
	}

	// Graceful TCP fallback via /image/scan (shadow_clean, deskew=false)
	raw, err := s.store.Get(ctx, key, MaxScanImageBytes)
	if err != nil || len(raw) == 0 || len(raw) > MaxScanImageBytes {
		return nil, "", false
	}
	scanned, err := s.py.ScanDocumentImage(ctx, pytools.ScanDocumentRequest{
		ImageData: raw,
		Mode:      "shadow_clean",
		Deskew:    false,
	})
	if err != nil || scanned.Data == "" {
		return nil, "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(scanned.Data)
	if err != nil || len(decoded) == 0 {
		return nil, "", false
	}
	return decoded, "image/jpeg", true
}

func (s *Service) handleGetAsset(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	key := strings.TrimPrefix(chi.URLParam(r, "*"), "/")
	if err := s.AuthorizeRead(r.Context(), actor, key); err != nil {
		return err
	}

	data, err := s.store.Get(r.Context(), key, MaxTotalUploadBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return httpx.ErrNotFound("资源不存在")
		}
		if errors.Is(err, storage.ErrInvalidKey) || errors.Is(err, storage.ErrSymlinkViolation) {
			return httpx.ErrBadRequest("无效的资源路径")
		}
		return err
	}

	etag := ComputeETag(key, len(data))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("ETag", etag)

	if MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}

	w.Header().Set("Content-Type", DetectServingMime(data))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return nil
}

type detectCornersBody struct {
	Data *string `json:"data"`
}

func (s *Service) handleDetectCorners(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.scanLimiter.Take(actor.ID); !ok {
		return httpx.ErrTooManyRequests("图片扫描请求过于频繁，请稍后重试", retry)
	}
	if s.py == nil {
		return &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "图片扫描服务繁忙，请稍后重试"}
	}

	var body detectCornersBody
	if err := httpx.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.Data == nil || len(*body.Data) < 4 || len(*body.Data) > 20_000_000 {
		return httpx.ErrBadRequest("数据校验失败")
	}
	imgBytes, err := decodeScanBitmap(*body.Data)
	if err != nil {
		return err
	}
	out, err := s.py.DetectDocumentCorners(r.Context(), imgBytes)
	if err != nil {
		switch pytools.StatusCode(err) {
		case http.StatusServiceUnavailable:
			return &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "图片扫描服务繁忙，请稍后重试"}
		case http.StatusUnprocessableEntity:
			return httpx.ErrBadRequest("图片无法解析，请重新上传清晰图片")
		default:
			return err
		}
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type scanImageBody struct {
	Data        *string        `json:"data"`
	Mode        *string        `json:"mode"`
	Corners     *[4][2]float64 `json:"corners"`
	RotationDeg *int           `json:"rotationDeg"`
	Deskew      *bool          `json:"deskew"`
}

func (s *Service) handleScanImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.scanLimiter.Take(actor.ID); !ok {
		return httpx.ErrTooManyRequests("图片扫描请求过于频繁，请稍后重试", retry)
	}
	if s.py == nil {
		return &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "图片扫描服务繁忙，请稍后重试"}
	}

	var body scanImageBody
	if err := httpx.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.Data == nil || len(*body.Data) < 4 || len(*body.Data) > 20_000_000 {
		return httpx.ErrBadRequest("数据校验失败")
	}
	mode := "shadow_clean"
	if body.Mode != nil {
		mode = *body.Mode
	}
	if mode != "auto" && mode != "shadow_clean" && mode != "perspective_scan" {
		return httpx.ErrBadRequest("数据校验失败")
	}
	rot := 0
	if body.RotationDeg != nil {
		rot = *body.RotationDeg
	}
	if rot != 0 && rot != 90 && rot != 180 && rot != 270 {
		return httpx.ErrBadRequest("数据校验失败")
	}
	deskew := true
	if body.Deskew != nil {
		deskew = *body.Deskew
	}
	if body.Corners != nil {
		for _, pt := range *body.Corners {
			if pt[0] < 0 || pt[0] > 1000 || pt[1] < 0 || pt[1] > 1000 {
				return httpx.ErrBadRequest("数据校验失败")
			}
		}
	}
	imgBytes, err := decodeScanBitmap(*body.Data)
	if err != nil {
		return err
	}
	if mode == "perspective_scan" && body.Corners == nil {
		return httpx.ErrBadRequest("透视拉平模式需要提供 4 个角点坐标")
	}

	out, err := s.py.ScanDocumentImage(r.Context(), pytools.ScanDocumentRequest{
		ImageData:   imgBytes,
		Mode:        mode,
		Corners:     body.Corners,
		RotationDeg: rot,
		Deskew:      deskew,
	})
	if err != nil {
		switch pytools.StatusCode(err) {
		case http.StatusServiceUnavailable:
			return &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "图片扫描服务繁忙，请稍后重试"}
		case http.StatusUnprocessableEntity:
			return httpx.ErrBadRequest("四角选区无效或图片无法扫描，请调整后重试")
		default:
			return err
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"data":        out.Data,
		"width":       out.Width,
		"height":      out.Height,
		"appliedWarp": out.AppliedWarp,
		"confident":   out.Confident,
		"corners":     out.Corners,
	})
	return nil
}

func decodeScanBitmap(b64 string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, httpx.ErrBadRequest("数据校验失败")
	}
	if len(raw) == 0 || len(raw) > MaxScanImageBytes {
		return nil, httpx.ErrBadRequest("扫描图片为空或超过 15 MB 大小上限")
	}
	mimeType, trimmed, ok := SniffAllowedUpload(raw)
	if !ok || mimeType == "application/pdf" {
		return nil, httpx.ErrBadRequest("扫描仅支持 JPG / PNG / WebP / HEIC 图片格式")
	}
	return trimmed, nil
}
