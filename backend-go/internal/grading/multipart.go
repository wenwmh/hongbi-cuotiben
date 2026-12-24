package grading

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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	legacyUploadJSONBodyLimit int64 = 48 * 1024 * 1024
	maxMultipartMetaBytes     int64 = 2 * 1024 * 1024
	maxMultipartFields              = 64
	multipartFramingOverhead  int64 = 2 * 1024 * 1024
	partReadIdleTimeout             = 30 * time.Second
)

type uploadFileJSON struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type streamedUploadFile struct {
	Field  string
	Asset  SourceAsset
	SHA256 string
}

type streamMultipartOpts struct {
	StoragePrefix string
	AllowedFields map[string]bool
	MinFiles      int
	MaxFiles      int
	MaxTotalBytes int64
}

type streamMultipartResult struct {
	Fields map[string]string
	Files  []streamedUploadFile
}

type uploadFingerprintItem struct {
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

func isMultipartRequest(r *http.Request) bool {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err == nil && strings.EqualFold(mt, "multipart/form-data")
}

// streamMultipartUpload streams multipart/form-data directly into store with constant memory
// and supports MinFiles == 0 (for optional file uploads on POST /batches, promote-paper, submissions/run).
func streamMultipartUpload(
	w http.ResponseWriter,
	r *http.Request,
	store storage.Store,
	opts streamMultipartOpts,
) (*streamMultipartResult, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") || params["boundary"] == "" {
		return nil, errUnsupportedMediaType("请使用 multipart/form-data 上传文件")
	}
	maxFiles := opts.MaxFiles
	if maxFiles <= 0 || maxFiles > assets.MaxUploadFiles {
		maxFiles = assets.MaxUploadFiles
	}
	maxTotal := opts.MaxTotalBytes
	if maxTotal <= 0 || maxTotal > assets.MaxTotalUploadBytes {
		maxTotal = assets.MaxTotalUploadBytes
	}
	if r.ContentLength > maxTotal+multipartFramingOverhead {
		w.Header().Set("Connection", "close")
		return nil, errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}

	rc := http.NewResponseController(w)
	refreshDeadline := func() { _ = rc.SetReadDeadline(time.Now().Add(partReadIdleTimeout)) }
	refreshDeadline()

	r.Body = http.MaxBytesReader(w, r.Body, maxTotal+multipartFramingOverhead)
	mr := multipart.NewReader(r.Body, params["boundary"])
	res := &streamMultipartResult{
		Fields: make(map[string]string),
		Files:  make([]streamedUploadFile, 0),
	}
	cleanup := func() {
		for _, f := range res.Files {
			_ = store.Delete(context.Background(), f.Asset.Key)
		}
	}

	var totalFieldBytes, totalFileBytes int64
	fieldCount, fileSeq := 0, 0
	for {
		refreshDeadline()
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanup()
			return nil, mapStreamUploadErr(w, err, true)
		}
		name := part.FormName()
		isFile := opts.AllowedFields[name] || part.FileName() != ""
		if !isFile {
			fieldCount++
			if fieldCount > maxMultipartFields {
				_ = part.Close()
				cleanup()
				return nil, errBadRequest("上传表单字段数量超出上限")
			}
			val, readErr := io.ReadAll(io.LimitReader(part, maxMultipartMetaBytes-totalFieldBytes+1))
			_ = part.Close()
			if readErr != nil {
				cleanup()
				return nil, mapStreamUploadErr(w, readErr, false)
			}
			totalFieldBytes += int64(len(val))
			if totalFieldBytes > maxMultipartMetaBytes {
				cleanup()
				w.Header().Set("Connection", "close")
				return nil, errPayloadTooLarge("表单元数据超出大小限制")
			}
			res.Fields[name] = string(val)
			continue
		}
		if !opts.AllowedFields[name] {
			_ = part.Close()
			cleanup()
			return nil, errBadRequest("包含不支持的上传文件字段")
		}
		if len(res.Files) >= maxFiles {
			_ = part.Close()
			cleanup()
			return nil, errBadRequest(fmt.Sprintf("单次上传最多包含 %d 个文件", maxFiles))
		}
		fileSeq++
		f, partErr := streamOneUploadPart(
			r.Context(), w, part, rc, store, opts.StoragePrefix, name, fileSeq, maxTotal-totalFileBytes,
		)
		_ = part.Close()
		if partErr != nil {
			cleanup()
			return nil, partErr
		}
		res.Files = append(res.Files, f)
		totalFileBytes += f.Asset.Bytes
	}
	if len(res.Files) < opts.MinFiles {
		cleanup()
		return nil, errBadRequest("请至少上传 1 个有效文件")
	}
	return res, nil
}

func streamOneUploadPart(
	ctx context.Context,
	w http.ResponseWriter,
	part *multipart.Part,
	rc *http.ResponseController,
	store storage.Store,
	prefix, field string,
	seq int,
	remainingTotal int64,
) (streamedUploadFile, error) {
	_ = rc.SetReadDeadline(time.Now().Add(partReadIdleTimeout))
	head := make([]byte, assets.PDFHeaderScanBytes)
	headLen, readErr := io.ReadFull(part, head)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return streamedUploadFile{}, mapStreamUploadErr(w, readErr, false)
	}
	head = head[:headLen]
	if len(head) == 0 {
		return streamedUploadFile{}, errBadRequest("上传的文件不能为空")
	}
	detMime, trimmedHead, ok := assets.SniffAllowedUpload(head)
	if !ok {
		return streamedUploadFile{}, errUnsupportedMediaType("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
	}
	if declared := assets.IsExplicitNonGenericMime(part.Header.Get("Content-Type")); declared != "" {
		declaredPDF := declared == "application/pdf" || declared == "application/x-pdf"
		if declaredPDF != (detMime == "application/pdf") {
			return streamedUploadFile{}, errBadRequest("文件内容与 MIME 不匹配")
		}
	}

	singleLimit := assets.MaxImageSingleFileBytes
	singleErrMsg := "单个图片文件不能超过 20 MB"
	if detMime == "application/pdf" {
		singleLimit = assets.MaxPDFSingleFileBytes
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
			return streamedUploadFile{}, errPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
		}
		return streamedUploadFile{}, errPayloadTooLarge(singleErrMsg)
	}

	ext := assets.DefaultExtForMime(detMime)
	key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
	if err := storage.ValidateKey(key); err != nil {
		return streamedUploadFile{}, errBadRequest("存储路径无效")
	}
	dr := &deadlineReader{
		r:           part,
		rc:          rc,
		timeout:     partReadIdleTimeout,
		lastRefresh: time.Now(),
	}
	hasher := sha256.New()
	counter := &countingReader{
		r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), dr), hasher),
	}
	if err := store.PutStream(ctx, key, counter, effectiveLimit); err != nil {
		_ = store.Delete(context.Background(), key)
		if errors.Is(err, storage.ErrByteBudget) {
			w.Header().Set("Connection", "close")
			if totalCapped {
				return streamedUploadFile{}, errPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
			}
			return streamedUploadFile{}, errPayloadTooLarge(singleErrMsg)
		}
		return streamedUploadFile{}, mapStreamUploadErr(w, err, false)
	}
	return streamedUploadFile{
		Field: field,
		Asset: SourceAsset{
			Key:   key,
			Mime:  detMime,
			Name:  assets.SanitizeFilename(part.FileName(), detMime, seq),
			Bytes: counter.n,
		},
		SHA256: hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

func mapStreamUploadErr(w http.ResponseWriter, err error, badForm bool) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		w.Header().Set("Connection", "close")
		return errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		w.Header().Set("Connection", "close")
		return errRequestTimeout("上传读取超时，请检查网络后重试")
	}
	if badForm {
		return errBadRequest("上传表单格式无效")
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

// deadlineReader refreshes the HTTP connection read deadline once per second during
// sustained streaming reads so slow-but-active 50 MiB uploads do not hit a hard 30s cap.
type deadlineReader struct {
	r           io.Reader
	rc          *http.ResponseController
	timeout     time.Duration
	lastRefresh time.Time
}

func (d *deadlineReader) Read(p []byte) (int, error) {
	n, err := d.r.Read(p)
	if n > 0 && d.rc != nil {
		now := time.Now()
		if now.Sub(d.lastRefresh) >= time.Second {
			_ = d.rc.SetReadDeadline(now.Add(d.timeout))
			d.lastRefresh = now
		}
	}
	return n, err
}
