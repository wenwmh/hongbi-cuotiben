package classroom

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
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
	maxClassroomFiles         = 20
	maxMultipartMetaBytes     = 2 * 1024 * 1024
	maxMultipartFieldCount    = 64
	multipartFramingAllowance = 2 * 1024 * 1024
	multipartIdleTimeout      = 30 * time.Second
)

type uploadFileJSON struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type multipartUploadOpts struct {
	StoragePrefix string
	FileField     string
	MinFiles      int
	MaxFiles      int
}

type multipartUploadResult struct {
	Fields map[string]string
	Files  []SourceAsset
}

// streamClassroomMultipart streams multipart/form-data directly into storage.Store (<4 MiB RAM),
// supporting MinFiles=0 (assignment attachments) or MinFiles=1 (student submissions), up to 20 files,
// 50 MiB per PDF, 20 MiB per image, and 64 MiB per request. Rolls back stored keys on any error.
func streamClassroomMultipart(
	w http.ResponseWriter,
	r *http.Request,
	store storage.Store,
	opts multipartUploadOpts,
) (*multipartUploadResult, error) {
	if store == nil {
		return nil, errConflict("存储服务未配置")
	}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") || params["boundary"] == "" {
		return nil, errUnsupportedMedia("请使用 multipart/form-data 上传文件")
	}
	maxFiles := opts.MaxFiles
	if maxFiles <= 0 || maxFiles > maxClassroomFiles {
		maxFiles = maxClassroomFiles
	}
	maxTotal := assets.MaxTotalUploadBytes
	if r.ContentLength > maxTotal+multipartFramingAllowance {
		w.Header().Set("Connection", "close")
		return nil, errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}

	rc := http.NewResponseController(w)
	refresh := func() { _ = rc.SetReadDeadline(time.Now().Add(multipartIdleTimeout)) }
	refresh()

	r.Body = http.MaxBytesReader(w, r.Body, maxTotal+multipartFramingAllowance)
	mr := multipart.NewReader(r.Body, params["boundary"])

	res := &multipartUploadResult{
		Fields: make(map[string]string),
		Files:  []SourceAsset{},
	}
	cleanup := func() {
		for _, f := range res.Files {
			_ = store.Delete(context.Background(), f.Key)
		}
	}

	var totalFieldBytes, totalFileBytes int64
	fieldCount := 0
	fileSeq := 0

	for {
		refresh()
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanup()
			return nil, mapMultipartErr(w, err, true)
		}

		name := part.FormName()
		isFile := name == opts.FileField || part.FileName() != ""
		if !isFile {
			fieldCount++
			if fieldCount > maxMultipartFieldCount {
				_ = part.Close()
				cleanup()
				return nil, errBadRequest("上传表单字段数量超出上限")
			}
			val, rerr := io.ReadAll(io.LimitReader(part, maxMultipartMetaBytes-totalFieldBytes+1))
			_ = part.Close()
			if rerr != nil {
				cleanup()
				return nil, mapMultipartErr(w, rerr, false)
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

		if name != opts.FileField {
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
		asset, perr := streamOneClassroomPart(r.Context(), w, part, rc, store, opts.StoragePrefix, fileSeq, maxTotal-totalFileBytes)
		_ = part.Close()
		if perr != nil {
			cleanup()
			return nil, perr
		}
		res.Files = append(res.Files, asset)
		totalFileBytes += asset.Bytes
	}

	if len(res.Files) < opts.MinFiles {
		cleanup()
		return nil, errBadRequest("请至少上传 1 个有效文件")
	}
	return res, nil
}

func streamOneClassroomPart(
	ctx context.Context,
	w http.ResponseWriter,
	part *multipart.Part,
	rc *http.ResponseController,
	store storage.Store,
	prefix string,
	seq int,
	remainingTotal int64,
) (SourceAsset, error) {
	_ = rc.SetReadDeadline(time.Now().Add(multipartIdleTimeout))
	head := make([]byte, assets.PDFHeaderScanBytes)
	n, rerr := io.ReadFull(part, head)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return SourceAsset{}, mapMultipartErr(w, rerr, false)
	}
	head = head[:n]
	if len(head) == 0 {
		return SourceAsset{}, errBadRequest("上传的文件不能为空")
	}

	detMime, trimmedHead, ok := assets.SniffAllowedUpload(head)
	if !ok {
		return SourceAsset{}, errUnsupportedMedia("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
	}
	if decl := assets.IsExplicitNonGenericMime(part.Header.Get("Content-Type")); decl != "" {
		declPDF := decl == "application/pdf" || decl == "application/x-pdf"
		if declPDF != (detMime == "application/pdf") {
			return SourceAsset{}, errBadRequest("文件内容与 MIME 不匹配")
		}
	}

	singleLim := assets.MaxImageSingleFileBytes
	singleMsg := "单个图片文件不能超过 20 MB"
	if detMime == "application/pdf" {
		singleLim = assets.MaxPDFSingleFileBytes
		singleMsg = "单个 PDF 文件不能超过 50 MB"
	}
	effLim := singleLim
	totalCapped := false
	if remainingTotal < effLim {
		effLim = remainingTotal
		totalCapped = true
	}
	if effLim <= 0 || int64(len(trimmedHead)) > effLim {
		w.Header().Set("Connection", "close")
		if totalCapped {
			return SourceAsset{}, errPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
		}
		return SourceAsset{}, errPayloadTooLarge(singleMsg)
	}

	ext := assets.DefaultExtForMime(detMime)
	key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
	if err := storage.ValidateKey(key); err != nil {
		return SourceAsset{}, errBadRequest("存储路径无效")
	}

	hasher := sha256.New()
	cr := &byteCountingReader{r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), part), hasher)}
	if err := store.PutStream(ctx, key, cr, effLim); err != nil {
		_ = store.Delete(context.Background(), key)
		if errors.Is(err, storage.ErrByteBudget) {
			w.Header().Set("Connection", "close")
			if totalCapped {
				return SourceAsset{}, errPayloadTooLarge("单次上传文件总大小不能超过 64 MB")
			}
			return SourceAsset{}, errPayloadTooLarge(singleMsg)
		}
		return SourceAsset{}, mapMultipartErr(w, err, false)
	}

	return SourceAsset{
		Key:    key,
		Name:   assets.SanitizeFilename(part.FileName(), detMime, seq),
		Mime:   detMime,
		Bytes:  cr.n,
		SHA256: hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

func persistBase64Uploads(ctx context.Context, store storage.Store, prefix string, items []uploadFileJSON, minFiles, maxFiles int) ([]SourceAsset, error) {
	if len(items) < minFiles || len(items) > maxFiles {
		return nil, errBadRequest("数据校验失败")
	}
	if len(items) == 0 {
		return []SourceAsset{}, nil
	}
	if store == nil {
		return nil, errConflict("存储服务未配置")
	}
	out := make([]SourceAsset, 0, len(items))
	cleanup := func() {
		for _, a := range out {
			_ = store.Delete(context.Background(), a.Key)
		}
	}
	var totalBytes int64
	for i, item := range items {
		if !validateSafeText(strings.TrimSpace(item.Name), 1, 200) || strings.TrimSpace(item.Data) == "" {
			cleanup()
			return nil, errBadRequest("数据校验失败")
		}
		cleanB64 := strings.Map(func(r rune) rune {
			if r == '\n' || r == '\r' || r == ' ' || r == '\t' {
				return -1
			}
			return r
		}, item.Data)
		raw, err := base64.StdEncoding.DecodeString(cleanB64)
		if err != nil || len(raw) == 0 {
			cleanup()
			return nil, errBadRequest("文件数据编码无效")
		}
		detMime, trimmed, ok := assets.SniffAllowedUpload(raw)
		if !ok {
			cleanup()
			return nil, errBadRequest("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
		}
		if decl := assets.IsExplicitNonGenericMime(item.Mime); decl != "" {
			if (decl == "application/pdf") != (detMime == "application/pdf") {
				cleanup()
				return nil, errBadRequest("文件内容与 MIME 不匹配")
			}
		}
		singleLim := assets.MaxImageSingleFileBytes
		if detMime == "application/pdf" {
			singleLim = assets.MaxPDFSingleFileBytes
		}
		if int64(len(trimmed)) > singleLim || totalBytes+int64(len(trimmed)) > assets.MaxTotalUploadBytes {
			cleanup()
			return nil, errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
		}
		totalBytes += int64(len(trimmed))
		ext := assets.DefaultExtForMime(detMime)
		key := fmt.Sprintf("%s/%s.%s", strings.TrimRight(prefix, "/"), uuid.NewString(), ext)
		if err := store.Put(ctx, key, trimmed); err != nil {
			cleanup()
			return nil, err
		}
		sum := sha256.Sum256(trimmed)
		out = append(out, SourceAsset{
			Key:    key,
			Name:   assets.SanitizeFilename(item.Name, detMime, i+1),
			Mime:   detMime,
			Bytes:  int64(len(trimmed)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return out, nil
}

func mapMultipartErr(w http.ResponseWriter, err error, badForm bool) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		w.Header().Set("Connection", "close")
		return errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		w.Header().Set("Connection", "close")
		return &StatusError{Status: http.StatusRequestTimeout, Message: "上传超时，请检查网络后重试"}
	}
	if badForm {
		return errBadRequest("上传表单格式无效")
	}
	return err
}

type byteCountingReader struct {
	r io.Reader
	n int64
}

func (c *byteCountingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func deleteAssetsBestEffort(store storage.Store, files []SourceAsset) {
	if store == nil {
		return
	}
	for _, f := range files {
		if f.Key != "" {
			_ = store.Delete(context.Background(), f.Key)
		}
	}
}
