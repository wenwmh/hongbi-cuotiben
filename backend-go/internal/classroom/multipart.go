package classroom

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
	maxClassroomFiles         = 20
	maxMultipartMetaBytes     = 2 * 1024 * 1024
	maxMultipartFieldCount    = 64
	multipartFramingAllowance = 2 * 1024 * 1024
	multipartIdleTimeout      = 30 * time.Second
)

type uploadFileJSON struct {
	Name optString `json:"name"`
	Mime optString `json:"mime"`
	Data optString `json:"data"`
}

type multipartUploadOpts struct {
	StoragePrefix     string
	FileField         string
	AllowedFormFields map[string]bool
	MinFiles          int
	MaxFiles          int
	IdleTimeout       time.Duration
}

type multipartUploadResult struct {
	Fields map[string]string
	Files  []SourceAsset
}

func isAllowedUploadMime(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif":
		return true
	default:
		return false
	}
}

// streamClassroomMultipart streams multipart/form-data directly into storage.Store (<4 MiB RAM),
// refreshing per-read idle deadlines via partDeadlineReader so >30s 50 MiB uploads never time out
// while actively transferring bytes. Rolls back stored keys on any error.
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
	idleTimeout := opts.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = multipartIdleTimeout
	}
	maxTotal := assets.MaxTotalUploadBytes
	if r.ContentLength > maxTotal+multipartFramingAllowance {
		w.Header().Set("Connection", "close")
		return nil, errPayloadTooLarge("上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）")
	}

	rc := http.NewResponseController(w)
	refresh := func() {
		now := time.Now()
		_ = rc.SetReadDeadline(now.Add(idleTimeout))
		_ = rc.SetWriteDeadline(now.Add(idleTimeout + 60*time.Second))
	}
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
			if len(opts.AllowedFormFields) > 0 && !opts.AllowedFormFields[name] {
				_ = part.Close()
				cleanup()
				return nil, errBadRequest("包含不支持的上传表单字段")
			}
			if _, dup := res.Fields[name]; dup {
				_ = part.Close()
				cleanup()
				return nil, errBadRequest("上传表单存在重复字段")
			}
			dr := newPartDeadlineReader(part, rc, idleTimeout)
			val, rerr := io.ReadAll(io.LimitReader(dr, maxMultipartMetaBytes-totalFieldBytes+1))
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
		asset, perr := streamOneClassroomPart(r.Context(), w, part, rc, store, opts.StoragePrefix, fileSeq, maxTotal-totalFileBytes, idleTimeout)
		_ = part.Close()
		if perr != nil {
			cleanup()
			return nil, perr
		}
		res.Files = append(res.Files, asset)
		totalFileBytes += asset.Bytes
	}

	_ = rc.SetWriteDeadline(time.Now().Add(180 * time.Second))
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
	idleTimeout time.Duration,
) (SourceAsset, error) {
	dr := newPartDeadlineReader(part, rc, idleTimeout)
	head := make([]byte, assets.PDFHeaderScanBytes)
	n, rerr := io.ReadFull(dr, head)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return SourceAsset{}, mapMultipartErr(w, rerr, false)
	}
	head = head[:n]
	if len(head) == 0 {
		return SourceAsset{}, errBadRequest("上传的文件不能为空")
	}

	detMime, trimmedHead, ok := assets.SniffAllowedUpload(head)
	if !ok {
		return SourceAsset{}, errBadRequest("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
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
	cr := &byteCountingReader{r: io.TeeReader(io.MultiReader(bytes.NewReader(trimmedHead), dr), hasher)}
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

type partDeadlineReader struct {
	r               io.Reader
	rc              *http.ResponseController
	idleTimeout     time.Duration
	refreshInterval time.Duration
	lastSet         time.Time
}

func newPartDeadlineReader(r io.Reader, rc *http.ResponseController, idleTimeout time.Duration) *partDeadlineReader {
	interval := time.Second
	if third := idleTimeout / 3; third > 0 && third < interval {
		interval = third
	}
	return &partDeadlineReader{r: r, rc: rc, idleTimeout: idleTimeout, refreshInterval: interval}
}

func (d *partDeadlineReader) Read(p []byte) (int, error) {
	now := time.Now()
	if d.lastSet.IsZero() || now.Sub(d.lastSet) >= d.refreshInterval {
		_ = d.rc.SetReadDeadline(now.Add(d.idleTimeout))
		_ = d.rc.SetWriteDeadline(now.Add(d.idleTimeout + 60*time.Second))
		d.lastSet = now
	}
	return d.r.Read(p)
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
