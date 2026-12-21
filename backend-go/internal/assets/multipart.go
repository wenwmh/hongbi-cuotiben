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
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	maxMultipartMetadataBytes int64 = 2 * 1024 * 1024
	maxMultipartFields              = 64
	multipartFramingOverhead  int64 = 2 * 1024 * 1024
	partReadIdleTimeout             = 30 * time.Second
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

// StreamMultipartUpload streams multipart/form-data files directly into store with constant memory (<4 MiB),
// enforcing 50 MiB/PDF, 20 MiB/image, 64 MiB/request, per-part read deadlines, and magic-byte MIME checks.
// On any error, all previously stored objects from this request are deleted atomically.
func StreamMultipartUpload(
	w http.ResponseWriter,
	r *http.Request,
	store storage.Store,
	opts StreamUploadOptions,
) (*StreamUploadResult, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") || params["boundary"] == "" {
		return nil, ErrUnsupportedMediaType("请使用 multipart/form-data 上传文件")
	}

	maxFiles := opts.MaxFiles
	if maxFiles <= 0 || maxFiles > MaxUploadFiles {
		maxFiles = MaxUploadFiles
	}
	maxTotal := opts.MaxTotalBytes
	if maxTotal <= 0 || maxTotal > MaxTotalUploadBytes {
		maxTotal = MaxTotalUploadBytes
	}

	// Fast-reject declared Content-Length exceeding total budget before touching disk.
	if r.ContentLength > maxTotal+multipartFramingOverhead {
		w.Header().Set("Connection", "close")
		return nil, ErrPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}

	allowedFields := opts.AllowedFields
	if len(allowedFields) == 0 {
		allowedFields = map[string]bool{"file": true, "files": true}
	}

	rc := http.NewResponseController(w)
	refreshDeadline := func() {
		_ = rc.SetReadDeadline(time.Now().Add(partReadIdleTimeout))
	}
	refreshDeadline()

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
		refreshDeadline()
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanupStored()
			return nil, mapStreamErr(w, err, true)
		}

		name := part.FormName()
		isFilePart := allowedFields[name] || part.FileName() != ""
		if !isFilePart {
			fieldCount++
			if fieldCount > maxMultipartFields {
				_ = part.Close()
				cleanupStored()
				return nil, ErrBadRequest("上传表单字段数量超出上限")
			}
			valBytes, readErr := io.ReadAll(io.LimitReader(part, maxMultipartMetadataBytes-totalFieldBytes+1))
			_ = part.Close()
			if readErr != nil {
				cleanupStored()
				return nil, mapStreamErr(w, readErr, false)
			}
			totalFieldBytes += int64(len(valBytes))
			if totalFieldBytes > maxMultipartMetadataBytes {
				cleanupStored()
				w.Header().Set("Connection", "close")
				return nil, ErrPayloadTooLarge("表单元数据超出大小限制")
			}
			res.Fields[name] = string(valBytes)
			continue
		}

		if !allowedFields[name] {
			_ = part.Close()
			cleanupStored()
			return nil, ErrBadRequest("包含不支持的上传文件字段")
		}
		if len(res.Files) >= maxFiles {
			_ = part.Close()
			cleanupStored()
			return nil, ErrBadRequest(fmt.Sprintf("单次上传最多包含 %d 个文件", maxFiles))
		}

		fileSeq++
		uploaded, partErr := streamOnePart(
			r.Context(), w, part, rc, store, opts.StoragePrefix, name, fileSeq, maxTotal-res.TotalBytes,
		)
		_ = part.Close()
		if partErr != nil {
			cleanupStored()
			return nil, partErr
		}
		res.Files = append(res.Files, uploaded)
		res.TotalBytes += uploaded.Bytes
	}

	if len(res.Files) == 0 {
		return nil, ErrBadRequest("请至少上传 1 个有效文件")
	}
	return res, nil
}

func streamOnePart(
	ctx context.Context,
	w http.ResponseWriter,
	part *multipart.Part,
	rc *http.ResponseController,
	store storage.Store,
	prefix, fieldName string,
	seq int,
	remainingTotal int64,
) (UploadedFile, error) {
	_ = rc.SetReadDeadline(time.Now().Add(partReadIdleTimeout))
	head := make([]byte, PDFHeaderScanBytes)
	headLen, readErr := io.ReadFull(part, head)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return UploadedFile{}, mapStreamErr(w, readErr, false)
	}
	head = head[:headLen]
	if len(head) == 0 {
		return UploadedFile{}, ErrBadRequest("上传的文件不能为空")
	}

	detectedMime, trimmedHead, ok := SniffAllowedUpload(head)
	if !ok {
		return UploadedFile{}, ErrUnsupportedMediaType("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
	}
	if declared := IsExplicitNonGenericMime(part.Header.Get("Content-Type")); declared != "" {
		declaredPDF := declared == "application/pdf" || declared == "application/x-pdf"
		if declaredPDF != (detectedMime == "application/pdf") {
			return UploadedFile{}, ErrBadRequest("文件内容与 MIME 不匹配")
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
			return UploadedFile{}, ErrPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
		}
		return UploadedFile{}, ErrPayloadTooLarge(singleErrMsg)
	}

	ext := DefaultExtForMime(detectedMime)
	key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
	if err := storage.ValidateKey(key); err != nil {
		return UploadedFile{}, ErrBadRequest("存储路径无效")
	}

	hasher := sha256.New()
	bodyReader := &deadlineReader{r: part, rc: rc, idleTimeout: partReadIdleTimeout}
	counter := &countingReader{r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), bodyReader), hasher)}

	if err := store.PutStream(ctx, key, counter, effectiveLimit); err != nil {
		_ = store.Delete(context.Background(), key)
		if errors.Is(err, storage.ErrByteBudget) {
			w.Header().Set("Connection", "close")
			if totalCapped {
				return UploadedFile{}, ErrPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
			}
			return UploadedFile{}, ErrPayloadTooLarge(singleErrMsg)
		}
		return UploadedFile{}, mapStreamErr(w, err, false)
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

func mapStreamErr(w http.ResponseWriter, err error, badFormFallback bool) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		w.Header().Set("Connection", "close")
		return ErrPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		w.Header().Set("Connection", "close")
		return ErrRequestTimeout("上传读取超时，请检查网络后重试")
	}
	if badFormFallback {
		return ErrBadRequest("上传表单格式无效")
	}
	return err
}

type deadlineReader struct {
	r           io.Reader
	rc          *http.ResponseController
	idleTimeout time.Duration
	lastSet     time.Time
}

func (d *deadlineReader) Read(p []byte) (int, error) {
	now := time.Now()
	if d.lastSet.IsZero() || now.Sub(d.lastSet) >= time.Second {
		_ = d.rc.SetReadDeadline(now.Add(d.idleTimeout))
		d.lastSet = now
	}
	return d.r.Read(p)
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
