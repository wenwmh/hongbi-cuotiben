package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
)

const (
	DefaultJSONBodyLimit int64 = 2 * 1024 * 1024
	AuthJSONBodyLimit    int64 = 65536
)

var (
	idRe        = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	usernameRe  = regexp.MustCompile(`^[a-z0-9_.-]{3,64}$`)
	classCodeRe = regexp.MustCompile(`^\d{6}$`)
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

// DecodeStrictJSON enforces maxBytes, strict single JSON object, and rejects unknown fields.
func DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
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
	if len(bytes.TrimSpace(raw)) == 0 {
		return ErrBadRequest("数据校验失败")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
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

func ValidateID(s string) bool {
	return idRe.MatchString(s)
}

func NormalizeUsername(raw string) (string, bool) {
	u := strings.ToLower(strings.TrimSpace(raw))
	return u, usernameRe.MatchString(u)
}

func ValidateRole(r string) bool {
	return r == "admin" || r == "teacher" || r == "student"
}

func ValidateEmbeddingMode(m string) bool {
	switch m {
	case "auto", "local", "provider", "rerank", "off":
		return true
	default:
		return false
	}
}

func ValidateRecheckMode(m string) bool {
	return m == "off" || m == "smart"
}

// LoginRequest matches @hongbi/schema login (strictObject).
type LoginRequest struct {
	Username *string `json:"username"`
	Password *string `json:"password"`
}

func (req *LoginRequest) Validate() (username, password string, err error) {
	if req.Username == nil || req.Password == nil {
		return "", "", ErrBadRequest("数据校验失败")
	}
	u, ok := NormalizeUsername(*req.Username)
	if !ok {
		return "", "", ErrBadRequest("数据校验失败")
	}
	if len(*req.Password) < 1 || len(*req.Password) > 256 {
		return "", "", ErrBadRequest("数据校验失败")
	}
	return u, *req.Password, nil
}

// RegisterRequest matches @hongbi/schema registerStudentInput plus optional teacher inviteCode.
type RegisterRequest struct {
	Username   *string        `json:"username"`
	Password   *string        `json:"password"`
	ClassCode  OptionalString `json:"classCode"`
	InviteCode OptionalString `json:"inviteCode"`
}

func (req *RegisterRequest) Validate(allowInviteField bool) (username, password, classCode, inviteCode string, err error) {
	if req.Username == nil || req.Password == nil {
		return "", "", "", "", ErrBadRequest("数据校验失败")
	}
	u, ok := NormalizeUsername(*req.Username)
	if !ok {
		return "", "", "", "", ErrBadRequest("数据校验失败")
	}
	if len(*req.Password) < 12 || len(*req.Password) > 256 {
		return "", "", "", "", ErrBadRequest("数据校验失败")
	}
	if req.ClassCode.Set {
		cc := strings.TrimSpace(req.ClassCode.Value)
		if cc != "" && !classCodeRe.MatchString(cc) {
			return "", "", "", "", ErrBadRequest("数据校验失败")
		}
		classCode = cc
	}
	if req.InviteCode.Set {
		if !allowInviteField {
			return "", "", "", "", ErrBadRequest("数据校验失败")
		}
		inviteCode = strings.TrimSpace(req.InviteCode.Value)
	}
	return u, *req.Password, classCode, inviteCode, nil
}

// PasswordPatchRequest matches @hongbi/schema passwordPatch (strictObject).
type PasswordPatchRequest struct {
	OldPassword *string `json:"oldPassword"`
	NewPassword *string `json:"newPassword"`
}

func (req *PasswordPatchRequest) Validate() (oldPass, newPass string, err error) {
	if req.OldPassword == nil || req.NewPassword == nil {
		return "", "", ErrBadRequest("数据校验失败")
	}
	if len(*req.OldPassword) < 1 || len(*req.OldPassword) > 256 {
		return "", "", ErrBadRequest("数据校验失败")
	}
	if len(*req.NewPassword) < 12 || len(*req.NewPassword) > 256 {
		return "", "", ErrBadRequest("数据校验失败")
	}
	return *req.OldPassword, *req.NewPassword, nil
}

// PrefsPatchRequest matches @hongbi/schema prefsPatch (strictObject).
type PrefsPatchRequest struct {
	Locale                  OptionalString         `json:"locale"`
	ProviderID              OptionalNullableString `json:"providerId"`
	PaperProviderID         OptionalNullableString `json:"paperProviderId"`
	HelperProviderID        OptionalNullableString `json:"helperProviderId"`
	RecheckProviderID       OptionalNullableString `json:"recheckProviderId"`
	EmbeddingMode           OptionalString         `json:"embeddingMode"`
	EmbeddingProviderID     OptionalNullableString `json:"embeddingProviderId"`
	DefaultGradePromptID    OptionalNullableString `json:"defaultGradePromptId"`
	DefaultExtractPromptID  OptionalNullableString `json:"defaultExtractPromptId"`
	DefaultHighRes          OptionalBool           `json:"defaultHighRes"`
	DefaultSolveBeforeGrade OptionalBool           `json:"defaultSolveBeforeGrade"`
	DefaultRecheckMode      OptionalString         `json:"defaultRecheckMode"`
}

func (req *PrefsPatchRequest) Validate() error {
	if req.Locale.Set && (len(req.Locale.Value) < 1 || len(req.Locale.Value) > 16) {
		return ErrBadRequest("数据校验失败")
	}
	if req.EmbeddingMode.Set && !ValidateEmbeddingMode(req.EmbeddingMode.Value) {
		return ErrBadRequest("数据校验失败")
	}
	if req.DefaultRecheckMode.Set && !ValidateRecheckMode(req.DefaultRecheckMode.Value) {
		return ErrBadRequest("数据校验失败")
	}
	for _, field := range []OptionalNullableString{
		req.ProviderID,
		req.PaperProviderID,
		req.HelperProviderID,
		req.RecheckProviderID,
		req.EmbeddingProviderID,
		req.DefaultGradePromptID,
		req.DefaultExtractPromptID,
	} {
		if field.Set && field.Value != nil && !ValidateID(*field.Value) {
			return ErrBadRequest("数据校验失败")
		}
	}
	return nil
}

// AdminCreateUserRequest matches POST /api/admin/users body.
type AdminCreateUserRequest struct {
	Username *string `json:"username"`
	Password *string `json:"password"`
	Role     *string `json:"role"`
}

func (req *AdminCreateUserRequest) Validate() (username, password, role string, err error) {
	if req.Username == nil || req.Password == nil || req.Role == nil {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	u, ok := NormalizeUsername(*req.Username)
	if !ok {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	if len(*req.Password) < 12 || len(*req.Password) > 256 {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	if !ValidateRole(*req.Role) {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	return u, *req.Password, *req.Role, nil
}

// AdminPatchUserRequest matches PATCH /api/admin/users/:id body.
type AdminPatchUserRequest struct {
	Role     OptionalString `json:"role"`
	Disabled OptionalBool   `json:"disabled"`
	Password OptionalString `json:"password"`
}

func (req *AdminPatchUserRequest) Validate() error {
	if req.Role.Set && !ValidateRole(req.Role.Value) {
		return ErrBadRequest("数据校验失败")
	}
	if req.Password.Set && (len(req.Password.Value) < 12 || len(req.Password.Value) > 256) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}
