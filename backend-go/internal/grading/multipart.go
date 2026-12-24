package grading

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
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
	hasher := sha256.New()
	counter := &countingReader{
		r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), part), hasher),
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

func decodeAndPersistJSONUploads(
	ctx context.Context,
	store storage.Store,
	prefix string,
	files []uploadFileJSON,
) ([]SourceAsset, []uploadFingerprintItem, error) {
	if len(files) == 0 {
		return []SourceAsset{}, []uploadFingerprintItem{}, nil
	}
	out := make([]SourceAsset, 0, len(files))
	fps := make([]uploadFingerprintItem, 0, len(files))
	var totalBytes int64
	cleanup := func() {
		for _, a := range out {
			_ = store.Delete(context.Background(), a.Key)
		}
	}
	for i, f := range files {
		cleaned := strings.ReplaceAll(strings.ReplaceAll(f.Data, "\n", ""), "\r", "")
		raw, err := base64.StdEncoding.DecodeString(cleaned)
		if err != nil || len(raw) == 0 {
			cleanup()
			return nil, nil, errBadRequest("上传文件内容无效")
		}
		totalBytes += int64(len(raw))
		if int64(len(raw)) > 20*1024*1024 || totalBytes > 32*1024*1024 {
			cleanup()
			return nil, nil, errBadRequest("上传超出单文件或整卷大小上限")
		}
		detMime, trimmed, ok := assets.SniffAllowedUpload(raw)
		if !ok {
			cleanup()
			return nil, nil, errBadRequest("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
		}
		if (f.Mime == "application/pdf") != (detMime == "application/pdf") {
			cleanup()
			return nil, nil, errBadRequest("文件内容与 MIME 不匹配")
		}
		ext := assets.DefaultExtForMime(detMime)
		key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
		if err := store.Put(ctx, key, trimmed); err != nil {
			cleanup()
			return nil, nil, err
		}
		sum := sha256.Sum256(trimmed)
		name := assets.SanitizeFilename(f.Name, detMime, i+1)
		out = append(out, SourceAsset{Key: key, Mime: detMime, Name: name, Bytes: int64(len(trimmed))})
		fps = append(fps, uploadFingerprintItem{
			Name:   name,
			Mime:   detMime,
			Bytes:  int64(len(trimmed)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return out, fps, nil
}

func jsonUploadFilesFingerprint(files []uploadFileJSON) []uploadFingerprintItem {
	out := make([]uploadFingerprintItem, 0, len(files))
	for _, f := range files {
		sum := sha256.Sum256([]byte(f.Data))
		out = append(out, uploadFingerprintItem{
			Name:   f.Name,
			Mime:   f.Mime,
			Bytes:  int64(len(f.Data)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return out
}

func streamedFilesFingerprint(files []streamedUploadFile) []uploadFingerprintItem {
	out := make([]uploadFingerprintItem, 0, len(files))
	for _, f := range files {
		out = append(out, uploadFingerprintItem{
			Name:   f.Asset.Name,
			Mime:   f.Asset.Mime,
			Bytes:  f.Asset.Bytes,
			SHA256: f.SHA256,
		})
	}
	return out
}

func sha256JSON(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func decodeStrictBytes(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errBadRequest("数据校验失败")
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errBadRequest("数据校验失败")
	}
	return nil
}
