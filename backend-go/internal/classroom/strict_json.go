package classroom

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
	"reflect"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// optString rejects explicit JSON null while distinguishing omitted from string value.
type optString struct {
	Set   bool
	Value string
}

func (o *optString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Set = true
	o.Value = s
	return nil
}

func (o optString) Ptr() *string {
	if !o.Set {
		return nil
	}
	v := o.Value
	return &v
}

// optBool rejects explicit JSON null while distinguishing omitted from boolean value.
type optBool struct {
	Set   bool
	Value bool
}

func (o *optBool) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err != nil {
		return err
	}
	o.Set = true
	o.Value = b
	return nil
}

func (o optBool) Ptr() *bool {
	if !o.Set {
		return nil
	}
	v := o.Value
	return &v
}

// optStringSlice rejects explicit JSON null while distinguishing omitted from []string.
type optStringSlice struct {
	Set   bool
	Value []string
}

func (o *optStringSlice) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var rawElems []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawElems); err != nil {
		return err
	}
	out := make([]string, len(rawElems))
	for i, elem := range rawElems {
		et := bytes.TrimSpace(elem)
		if bytes.Equal(et, []byte("null")) {
			return errors.New("null element not allowed")
		}
		if err := json.Unmarshal(et, &out[i]); err != nil {
			return err
		}
	}
	o.Set = true
	o.Value = out
	return nil
}

// optUploadFiles rejects explicit JSON null and validates every uploadFileJSON object strictly.
type optUploadFiles struct {
	Set   bool
	Value []uploadFileJSON
}

func (o *optUploadFiles) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var rawElems []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawElems); err != nil {
		return err
	}
	out := make([]uploadFileJSON, len(rawElems))
	for i, elem := range rawElems {
		if err := decodeStrictJSONBytes(elem, &out[i]); err != nil {
			return err
		}
	}
	o.Set = true
	o.Value = out
	return nil
}

// decodeStrictJSONBytes decodes a JSON object into a struct pointer while enforcing:
// 1. Single top-level JSON object (no trailing tokens/garbage);
// 2. Exact case-sensitive top-level field names matching struct JSON tags;
// 3. Zero duplicate keys and zero unknown fields.
func decodeStrictJSONBytes(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errBadRequest("数据校验失败")
	}
	if err := validateExactStructKeys(trimmed, dst); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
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

func validateExactStructKeys(trimmed []byte, dst any) error {
	rt := reflect.TypeOf(dst)
	if rt == nil || rt.Kind() != reflect.Pointer || rt.Elem().Kind() != reflect.Struct {
		return errBadRequest("数据校验失败")
	}
	elem := rt.Elem()
	allowed := make(map[string]struct{}, elem.NumField())
	for i := 0; i < elem.NumField(); i++ {
		sf := elem.Field(i)
		if sf.PkgPath != "" {
			continue
		}
		tag := sf.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if name == "" {
			name = sf.Name
		}
		allowed[name] = struct{}{}
	}

	dec := json.NewDecoder(bytes.NewReader(trimmed))
	tok, err := dec.Token()
	if err != nil {
		return errBadRequest("数据校验失败")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return errBadRequest("数据校验失败")
	}
	seen := make(map[string]struct{}, len(allowed))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return errBadRequest("数据校验失败")
		}
		key, ok := keyTok.(string)
		if !ok {
			return errBadRequest("数据校验失败")
		}
		if _, known := allowed[key]; !known {
			return errBadRequest("数据校验失败")
		}
		if _, dup := seen[key]; dup {
			return errBadRequest("数据校验失败")
		}
		seen[key] = struct{}{}
		var discard json.RawMessage
		if err := dec.Decode(&discard); err != nil {
			return errBadRequest("数据校验失败")
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return errBadRequest("数据校验失败")
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return errBadRequest("数据校验失败")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errBadRequest("数据校验失败")
	}
	return nil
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
		if !item.Name.Set || !item.Mime.Set || !item.Data.Set {
			cleanup()
			return nil, errBadRequest("数据校验失败")
		}
		if !validateSafeText(strings.TrimSpace(item.Name.Value), 1, 200) || strings.TrimSpace(item.Data.Value) == "" || !isAllowedUploadMime(item.Mime.Value) {
			cleanup()
			return nil, errBadRequest("数据校验失败")
		}
		cleanB64 := strings.Map(func(r rune) rune {
			if r == '\n' || r == '\r' || r == ' ' || r == '\t' {
				return -1
			}
			return r
		}, item.Data.Value)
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
		if decl := assets.IsExplicitNonGenericMime(item.Mime.Value); decl != "" {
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
			Name:   assets.SanitizeFilename(item.Name.Value, detMime, i+1),
			Mime:   detMime,
			Bytes:  int64(len(trimmed)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return out, nil
}
