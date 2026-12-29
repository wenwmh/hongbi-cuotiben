package httpx

import (
	"bufio"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const orphanMinimumAge = 24 * time.Hour

type orphanReport struct {
	DryRun  bool  `json:"dryRun"`
	Files   int   `json:"files"`
	Bytes   int64 `json:"bytes"`
	Deleted int   `json:"deleted"`
}

func (s *Server) storageOrphans(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}
	cfg := s.Config()
	if cfg == nil || cfg.LocalStorageDir == "" || (cfg.StorageDriver != "" && cfg.StorageDriver != "local") {
		return ErrConflict("当前存储驱动不支持本地文件巡检")
	}
	var body struct {
		DryRun *bool `json:"dryRun"`
	}
	// Even when a client sends Content-Type: application/json, an empty
	// chunked POST is the default scan. Peek without consuming JSON bytes.
	if r.Body != nil && r.ContentLength != 0 {
		reader := bufio.NewReader(r.Body)
		if _, err := reader.Peek(1); err != nil && err != io.EOF {
			return ErrBadRequest("请求体读取失败")
		} else if err == nil {
			r.Body = io.NopCloser(reader)
			if err := DecodeOptionalStrictJSON(w, r, 1024, &body); err != nil {
				return err
			}
		}
	}
	report := orphanReport{DryRun: body.DryRun == nil || *body.DryRun}
	root := cfg.LocalStorageDir
	store, err := storage.NewLocalFS(root)
	if err != nil {
		return err
	}
	cutoff := s.Now().Add(-orphanMinimumAge)
	candidates := map[string]fs.FileInfo{}
	var keys []string
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := r.Context().Err(); err != nil {
			return err
		}
		if path == root {
			return nil
		}
		key, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		key = filepath.ToSlash(key)
		if d.IsDir() {
			prefix, _, _ := strings.Cut(key, "/")
			switch prefix {
			case "originals", "questions", "papers", "assignments", "submissions", "uploads", "exports", "pages", "mistakes", "batches":
				return nil
			default:
				return fs.SkipDir
			}
		}
		if !strings.Contains(key, "/") || !d.Type().IsRegular() || storage.ValidateKey(key) != nil {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
			candidates[key] = info
			keys = append(keys, key)
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	var retained map[string]bool
	grading := GradingService(s)
	err = db.VisitOrphans(r.Context(), s.Pool(), keys, report.DryRun, func(key string) error {
		// On a cleanup pass the transaction holds the reference locks here.
		if retained == nil && grading != nil {
			retained = grading.RetainedAssetKeys()
		}
		if retained[key] {
			return nil
		}
		info, err := os.Lstat(filepath.Join(root, key))
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !os.SameFile(candidates[key], info) || !info.Mode().IsRegular() || !info.ModTime().Before(cutoff) {
			return nil
		}
		report.Files++
		report.Bytes += info.Size()
		if !report.DryRun {
			if err := store.Delete(r.Context(), key); err != nil {
				return err
			}
			report.Deleted++
		}
		return nil
	})
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "55P03" {
			return ErrConflict("文件引用正在更新，请稍后重试")
		}
		return err
	}
	WriteJSON(w, http.StatusOK, report)
	return nil
}
