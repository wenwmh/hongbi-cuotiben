package assets

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// AuthFunc authenticates an HTTP request and returns the current Actor.
type AuthFunc func(r *http.Request) (Actor, error)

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
	scanLimiter   *WindowLimiter
	uploadLimiter *WindowLimiter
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
		scanLimiter:   NewWindowLimiter(60, time.Minute),
		uploadLimiter: NewWindowLimiter(120, time.Minute),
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
			WriteError(w, s.logger, err)
		}
	}
}

func (s *Service) handleUpload(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.uploadLimiter.Take(actor.ID); !ok {
		return ErrTooManyRequests("上传请求过于频繁，请稍后重试", retry)
	}
	release, err := s.concurrency.Acquire(r.Context(), actor.ID)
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
				ext := DefaultExtForMime(normMime)
				oldKey := f.Key
				targetKey := oldKey
				if !strings.HasSuffix(strings.ToLower(oldKey), "."+ext) {
					targetKey = fmt.Sprintf("uploads/%s/%s.%s", actor.ID, uuid.NewString(), ext)
				}
				if putErr := s.store.Put(r.Context(), targetKey, normBytes); putErr == nil {
					if targetKey != oldKey {
						_ = s.store.Delete(context.Background(), oldKey)
					}
					sum := sha256.Sum256(normBytes)
					result.TotalBytes += int64(len(normBytes)) - f.Bytes
					f.Key = targetKey
					f.Bytes = int64(len(normBytes))
					f.Mime = normMime
					f.SHA256 = hex.EncodeToString(sum[:])
				}
			}
		}
	}

	WriteJSON(w, http.StatusCreated, map[string]any{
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
		// Register cleanup BEFORE invoking py-tools so cancelled/timed-out calls never leak files.
		defer RemoveWorkPath(s.workDir, outRel, false, s.logger)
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
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("py-tools /v2 normalize failed, falling back to TCP /image/scan", "key", key, "err", err)
			}
		} else if resp.OutputRelPath != "" {
			data, rErr := ReadWorkFileLimited(s.workDir, outRel, resp.OutputRelPath, true, MaxImageSingleFileBytes)
			if rErr == nil && len(data) > 0 {
				mimeOut := strings.TrimSpace(resp.Mime)
				if mimeOut == "" {
					mimeOut = "image/jpeg"
				}
				return data, mimeOut, true
			}
			if rErr != nil && s.logger != nil {
				s.logger.Warn("failed to read /v2 normalized image from workDir, falling back", "key", key, "err", rErr)
			}
		}
	}

	raw, err := s.store.Get(ctx, key, MaxScanImageBytes)
	if err != nil || len(raw) == 0 || len(raw) > MaxScanImageBytes {
		return nil, "", false
	}
	scanned, err := s.py.ScanDocumentImage(ctx, pytools.ScanDocumentRequest{
		ImageData: raw,
		Mode:      "auto",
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

	if inm := strings.TrimSpace(r.Header.Get("If-None-Match")); inm != "" {
		if statter, ok := s.store.(interface {
			Stat(ctx context.Context, key string) (storage.ObjectStat, error)
		}); ok {
			st, stErr := statter.Stat(r.Context(), key)
			if stErr != nil {
				return mapAssetStoreErr(stErr)
			}
			etag := ComputeETag(key, int(st.Size))
			if MatchesIfNoneMatch(inm, etag) {
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.Header().Set("Cache-Control", "private, max-age=300")
				w.Header().Set("Vary", "Cookie")
				w.Header().Set("ETag", etag)
				w.WriteHeader(http.StatusNotModified)
				return nil
			}
		}
	}

	if sr, ok := s.store.(storage.StreamReader); ok {
		rc, size, err := sr.OpenRead(r.Context(), key, MaxTotalUploadBytes)
		if err != nil {
			return mapAssetStoreErr(err)
		}
		defer rc.Close()

		etag := ComputeETag(key, int(size))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "private, max-age=300")
		w.Header().Set("Vary", "Cookie")
		w.Header().Set("ETag", etag)
		if MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return nil
		}

		var sniff [512]byte
		n, readErr := io.ReadFull(rc, sniff[:])
		if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
			return readErr
		}
		if _, seekErr := rc.Seek(0, io.SeekStart); seekErr != nil {
			return seekErr
		}
		w.Header().Set("Content-Type", DetectServingMime(sniff[:n]))
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, io.LimitReader(rc, size))
		return nil
	}

	data, err := s.store.Get(r.Context(), key, MaxTotalUploadBytes)
	if err != nil {
		return mapAssetStoreErr(err)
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

func mapAssetStoreErr(err error) error {
	if errors.Is(err, storage.ErrNotFound) {
		return ErrNotFound("资源不存在")
	}
	if errors.Is(err, storage.ErrInvalidKey) || errors.Is(err, storage.ErrSymlinkViolation) {
		return ErrBadRequest("无效的资源路径")
	}
	return err
}
