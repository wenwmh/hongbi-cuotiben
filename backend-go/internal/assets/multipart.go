package assets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	maxMultipartMetadataBytes int64 = 2 * 1024 * 1024
	maxMultipartFields              = 64
	multipartFramingOverhead  int64 = 2 * 1024 * 1024
)

// UploadedFile describes one streamed file persisted directly to storage.Store.
type UploadedFile struct {
	Field  string `json:"field,omitempty"`
	Key    string `json:"key"`
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// StreamUploadOptions configures streaming multipart upload budgets and storage prefix.
type StreamUploadOptions struct {
	StoragePrefix string
	AllowedFields map[string]bool // nil allows "file" and "files"
	MaxFiles      int
	MaxTotalBytes int64
}

// StreamUploadResult contains parsed form fields and persisted uploaded file descriptors.
type StreamUploadResult struct {
	Fields     map[string]string
	Files      []UploadedFile
	TotalBytes int64
}

// UploadConcurrencyLimiter bounds simultaneous multipart streams with bounded wait queue.
type UploadConcurrencyLimiter struct {
	mu            sync.Mutex
	active        int
	maxConcurrent int
	maxQueued     int
	waitTimeout   time.Duration
	waiters       []chan struct{}
}

func NewUploadConcurrencyLimiter(maxConcurrent, maxQueued int, waitTimeout time.Duration) *UploadConcurrencyLimiter {
	if maxConcurrent < 1 {
		maxConcurrent = 10
	}
	if maxQueued < 0 {
		maxQueued = 24
	}
	if waitTimeout <= 0 {
		waitTimeout = 15 * time.Second
	}
	return &UploadConcurrencyLimiter{
		maxConcurrent: maxConcurrent,
		maxQueued:     maxQueued,
		waitTimeout:   waitTimeout,
	}
}

func (l *UploadConcurrencyLimiter) Acquire(ctx context.Context) (func(), error) {
	l.mu.Lock()
	if l.active < l.maxConcurrent {
		l.active++
		l.mu.Unlock()
		return l.releaser(), nil
	}
	if len(l.waiters) >= l.maxQueued {
		l.mu.Unlock()
		return nil, httpx.ErrTooManyRequests("当前上传任务较多，请稍后重试", 2)
	}
	ch := make(chan struct{})
	l.waiters = append(l.waiters, ch)
	l.mu.Unlock()

	timer := time.NewTimer(l.waitTimeout)
	defer timer.Stop()

	select {
	case <-ch:
		return l.releaser(), nil
	case <-ctx.Done():
		if l.removeWaiter(ch) {
			return nil, &httpx.AppError{Status: http.StatusRequestTimeout, Message: "上传连接已断开"}
		}
		// Handoff already occurred concurrently; release slot immediately.
		l.releaser()()
		return nil, &httpx.AppError{Status: http.StatusRequestTimeout, Message: "上传连接已断开"}
	case <-timer.C:
		if l.removeWaiter(ch) {
			return nil, &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "当前上传队列繁忙，请稍后重试"}
		}
		l.releaser()()
		return nil, &httpx.AppError{Status: http.StatusServiceUnavailable, Message: "当前上传队列繁忙，请稍后重试"}
	}
}

func (l *UploadConcurrencyLimiter) removeWaiter(target chan struct{}) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for i, w := range l.waiters {
		if w == target {
			l.waiters = append(l.waiters[:i], l.waiters[i+1:]...)
			return true
		}
	}
	return false
}

func (l *UploadConcurrencyLimiter) releaser() func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if len(l.waiters) > 0 {
				next := l.waiters[0]
				l.waiters = l.waiters[1:]
				close(next)
				return
			}
			if l.active > 0 {
				l.active--
			}
		})
	}
}

// StreamMultipartUpload streams multipart/form-data files directly into store with constant memory (<4 MiB),
// enforcing 50 MiB/PDF, 20 MiB/image, 64 MiB/request, and magic-byte MIME verification.
// On any error, all previously stored objects from this request are deleted atomically.
func StreamMultipartUpload(
	w http.ResponseWriter,
	r *http.Request,
	store storage.Store,
	opts StreamUploadOptions,
) (*StreamUploadResult, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") || params["boundary"] == "" {
		return nil, httpx.ErrUnsupportedMediaType("请使用 multipart/form-data 上传文件")
	}

	maxFiles := opts.MaxFiles
	if maxFiles <= 0 || maxFiles > MaxUploadFiles {
		maxFiles = MaxUploadFiles
	}
	maxTotal := opts.MaxTotalBytes
	if maxTotal <= 0 || maxTotal > MaxTotalUploadBytes {
		maxTotal = MaxTotalUploadBytes
	}

	allowedFields := opts.AllowedFields
	if len(allowedFields) == 0 {
		allowedFields = map[string]bool{"file": true, "files": true}
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxTotal+multipartFramingOverhead)
	mr := multipart.NewReader(r.Body, params["boundary"])

	res := &StreamUploadResult{
		Fields: make(map[string]string),
		Files:  make([]UploadedFile, 0),
	}
	cleanupStored := func() {
		for _, f := range res.Files {
			_ = store.Delete(context.Background(), f.Key)
		}
	}

	var totalFieldBytes int64
	fieldCount := 0
	fileSeq := 0

	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanupStored()
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				w.Header().Set("Connection", "close")
				return nil, httpx.ErrPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
			}
			return nil, httpx.ErrBadRequest("上传表单格式无效")
		}

		name := part.FormName()
		isFilePart := allowedFields[name] || part.FileName() != ""
		if !isFilePart {
			fieldCount++
			if fieldCount > maxMultipartFields {
				_ = part.Close()
				cleanupStored()
				return nil, httpx.ErrBadRequest("上传表单字段数量超出上限")
			}
			valBytes, readErr := io.ReadAll(io.LimitReader(part, maxMultipartMetadataBytes-totalFieldBytes+1))
			_ = part.Close()
			if readErr != nil {
				cleanupStored()
				return nil, mapStreamErr(w, readErr)
			}
			totalFieldBytes += int64(len(valBytes))
			if totalFieldBytes > maxMultipartMetadataBytes {
				cleanupStored()
				w.Header().Set("Connection", "close")
				return nil, httpx.ErrPayloadTooLarge("表单元数据超出大小限制")
			}
			res.Fields[name] = string(valBytes)
			continue
		}

		if !allowedFields[name] {
			_ = part.Close()
			cleanupStored()
			return nil, httpx.ErrBadRequest("包含不支持的上传文件字段")
		}
		if len(res.Files) >= maxFiles {
			_ = part.Close()
			cleanupStored()
			return nil, httpx.ErrBadRequest(fmt.Sprintf("单次上传最多包含 %d 个文件", maxFiles))
		}

		fileSeq++
		uploaded, partErr := streamOnePart(r.Context(), w, part, store, opts.StoragePrefix, name, fileSeq, maxTotal-res.TotalBytes)
		_ = part.Close()
		if partErr != nil {
			cleanupStored()
			return nil, partErr
		}
		res.Files = append(res.Files, uploaded)
		res.TotalBytes += uploaded.Bytes
	}

	if len(res.Files) == 0 {
		return nil, httpx.ErrBadRequest("请至少上传 1 个有效文件")
	}
	return res, nil
}

func streamOnePart(
	ctx context.Context,
	w http.ResponseWriter,
	part *multipart.Part,
	store storage.Store,
	prefix, fieldName string,
	seq int,
	remainingTotal int64,
) (UploadedFile, error) {
	head := make([]byte, PDFHeaderScanBytes)
	headLen, readErr := io.ReadFull(part, head)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return UploadedFile{}, mapStreamErr(w, readErr)
	}
	head = head[:headLen]
	if len(head) == 0 {
		return UploadedFile{}, httpx.ErrBadRequest("上传的文件不能为空")
	}

	detectedMime, trimmedHead, ok := SniffAllowedUpload(head)
	if !ok {
		return UploadedFile{}, httpx.ErrUnsupportedMediaType("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
	}
	if declared := IsExplicitNonGenericMime(part.Header.Get("Content-Type")); declared != "" {
		declaredPDF := declared == "application/pdf" || declared == "application/x-pdf"
		if declaredPDF != (detectedMime == "application/pdf") {
			return UploadedFile{}, httpx.ErrBadRequest("文件内容与 MIME 不匹配")
		}
	}

	singleLimit := MaxImageSingleFileBytes
	singleErrMsg := "单个图片文件不能超过 20 MB"
	if detectedMime == "application/pdf" {
		singleLimit = MaxPDFSingleFileBytes
		singleErrMsg = "单个 PDF 文件不能超过 50 MB"
	}

	effectiveLimit := singleLimit
	totalCapped := false
	if remainingTotal < effectiveLimit {
		effectiveLimit = remainingTotal
		totalCapped = true
	}
	if effectiveLimit <= 0 || int64(len(trimmedHead)) > effectiveLimit {
		w.Header().Set("Connection", "close")
		if totalCapped {
			return UploadedFile{}, httpx.ErrPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
		}
		return UploadedFile{}, httpx.ErrPayloadTooLarge(singleErrMsg)
	}

	ext := DefaultExtForMime(detectedMime)
	key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
	if err := storage.ValidateKey(key); err != nil {
		return UploadedFile{}, httpx.ErrBadRequest("存储路径无效")
	}

	hasher := sha256.New()
	counter := &countingReader{r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), part), hasher)}

	if err := store.PutStream(ctx, key, counter, effectiveLimit); err != nil {
		_ = store.Delete(context.Background(), key)
		if errors.Is(err, storage.ErrByteBudget) {
			w.Header().Set("Connection", "close")
			if totalCapped {
				return UploadedFile{}, httpx.ErrPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
			}
			return UploadedFile{}, httpx.ErrPayloadTooLarge(singleErrMsg)
		}
		return UploadedFile{}, mapStreamErr(w, err)
	}

	return UploadedFile{
		Field:  fieldName,
		Key:    key,
		Name:   SanitizeFilename(part.FileName(), detectedMime, seq),
		Mime:   detectedMime,
		Bytes:  counter.n,
		SHA256: hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

func mapStreamErr(w http.ResponseWriter, err error) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		w.Header().Set("Connection", "close")
		return httpx.ErrPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}
	return err
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}
