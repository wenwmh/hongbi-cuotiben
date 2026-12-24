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
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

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
		trimmedName := strings.TrimSpace(f.Name)
		if trimmedName == "" || len([]rune(trimmedName)) > 240 || !noNul(trimmedName) {
			cleanup()
			return nil, nil, errBadRequest("上传文件名无效")
		}
		if f.Mime != "" && !allowedJSONUploadMimes[f.Mime] {
			cleanup()
			return nil, nil, errBadRequest("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
		}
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
		if f.Mime != "" && (f.Mime == "application/pdf") != (detMime == "application/pdf") {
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
		name := assets.SanitizeFilename(trimmedName, detMime, i+1)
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
		cleaned := strings.ReplaceAll(strings.ReplaceAll(f.Data, "\n", ""), "\r", "")
		if raw, err := base64.StdEncoding.DecodeString(cleaned); err == nil && len(raw) > 0 {
			if detMime, trimmed, ok := assets.SniffAllowedUpload(raw); ok {
				sum := sha256.Sum256(trimmed)
				out = append(out, uploadFingerprintItem{
					Name:   strings.TrimSpace(f.Name),
					Mime:   detMime,
					Bytes:  int64(len(trimmed)),
					SHA256: hex.EncodeToString(sum[:]),
				})
				continue
			}
		}
		sum := sha256.Sum256([]byte(f.Data))
		out = append(out, uploadFingerprintItem{
			Name:   strings.TrimSpace(f.Name),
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

// sha256JSON hashes the JSON representation of v without HTML-escaping (<, >, &),
// aligning with Node's JSON.stringify digests.
func sha256JSON(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	raw := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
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
