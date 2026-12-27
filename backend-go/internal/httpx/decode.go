package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"reflect"
	"strings"
)

const (
	DefaultJSONBodyLimit int64 = 2 * 1024 * 1024
	AuthJSONBodyLimit    int64 = 65536
)

// OptionalNullableString distinguishes omitted JSON field, explicit null, and string value.
type OptionalNullableString struct {
	Set   bool
	Value *string
}

func (o *OptionalNullableString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Value = &s
	return nil
}

// OptionalString rejects explicit null while distinguishing omitted from string value.
type OptionalString struct {
	Set   bool
	Value string
}

func (o *OptionalString) UnmarshalJSON(data []byte) error {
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

// OptionalBool rejects explicit null while distinguishing omitted from boolean value.
type OptionalBool struct {
	Set   bool
	Value bool
}

func (o *OptionalBool) UnmarshalJSON(data []byte) error {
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

func isJSONContentType(ct string) bool {
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	mt := strings.ToLower(mediaType)
	return mt == "application/json" || strings.HasSuffix(mt, "+json")
}

// DecodeStrictJSON enforces JSON Content-Type, maxBytes, a single top-level JSON object,
// exact case-sensitive top-level keys without duplicates, and disallows unknown fields.
func DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		return ErrUnsupportedMediaType("不支持的请求体类型")
	}
	if maxBytes <= 0 {
		maxBytes = DefaultJSONBodyLimit
	}
	limited := http.MaxBytesReader(w, r.Body, maxBytes)
	raw, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return maxErr
		}
		return ErrBadRequest("数据校验失败")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ErrBadRequest("数据校验失败")
	}
	if err := validateExactObjectKeys(trimmed, dst); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrBadRequest("数据校验失败")
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}

func validateExactObjectKeys(trimmed []byte, dst any) error {
	rt := reflect.TypeOf(dst)
	if rt == nil || rt.Kind() != reflect.Pointer || rt.Elem().Kind() != reflect.Struct {
		return ErrBadRequest("数据校验失败")
	}
	elem := rt.Elem()
	allowed := make(map[string]struct{}, elem.NumField())
	// Unnamed embedded structs contribute their promoted JSON fields,
	// not the Go type name. Explicitly tagged fields retain their wire name.
	for _, sf := range reflect.VisibleFields(elem) {
		if sf.Anonymous && sf.Tag.Get("json") == "" {
			continue
		}
		if len(sf.Index) > 1 && elem.Field(sf.Index[0]).Tag.Get("json") != "" {
			continue
		}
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
		return ErrBadRequest("数据校验失败")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return ErrBadRequest("数据校验失败")
	}
	seen := make(map[string]struct{}, len(allowed))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return ErrBadRequest("数据校验失败")
		}
		key, ok := keyTok.(string)
		if !ok {
			return ErrBadRequest("数据校验失败")
		}
		if _, known := allowed[key]; !known {
			return ErrBadRequest("数据校验失败")
		}
		if _, dup := seen[key]; dup {
			return ErrBadRequest("数据校验失败")
		}
		seen[key] = struct{}{}
		var discard json.RawMessage
		if err := dec.Decode(&discard); err != nil {
			return ErrBadRequest("数据校验失败")
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return ErrBadRequest("数据校验失败")
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return ErrBadRequest("数据校验失败")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}
