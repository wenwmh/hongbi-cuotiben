package httpx

import (
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

var (
	idRe        = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	classCodeRe = regexp.MustCompile(`^\d{6}$`)
)

// UTF16Len returns JavaScript string.length (UTF-16 code unit count) and reports valid UTF-8.
func UTF16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

func validPasswordLen(s string, minUTF16, maxUTF16 int) bool {
	if len(s) > crypto.MaxPasswordBytes {
		return false
	}
	units, ok := UTF16Len(s)
	return ok && units >= minUTF16 && units <= maxUTF16
}

func ValidateID(s string) bool {
	return idRe.MatchString(s)
}

func NormalizeUsername(raw string) (string, bool) {
	return identity.NormalizeUsername(raw)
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
	if !validPasswordLen(*req.Password, 1, 256) {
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
	if !validPasswordLen(*req.Password, 12, 256) {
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
	if !validPasswordLen(*req.OldPassword, 1, 256) {
		return "", "", ErrBadRequest("数据校验失败")
	}
	if !validPasswordLen(*req.NewPassword, 12, 256) {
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
	if req.Locale.Set {
		units, ok := UTF16Len(req.Locale.Value)
		if !ok || units < 1 || units > 16 {
			return ErrBadRequest("数据校验失败")
		}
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
	DisplayName string  `json:"displayName"`
	Username    *string `json:"username"`
	Password    *string `json:"password"`
	Role        *string `json:"role"`
}

func (req *AdminCreateUserRequest) Validate() (username, password, role string, err error) {
	if req.Username == nil || req.Password == nil || req.Role == nil {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	u, ok := NormalizeUsername(*req.Username)
	if !ok {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	req.DisplayName = strings.TrimSpace(req.DisplayName)
	if *req.Role == "student" {
		if !identity.ValidTemporary(*req.Password) || (req.DisplayName != "" && !identity.ValidDisplayName(req.DisplayName)) {
			return "", "", "", ErrBadRequest("姓名或临时密码格式错误，临时密码需 8–256 位")
		}
		if req.DisplayName == "" {
			req.DisplayName = u
		}
	} else if req.DisplayName != "" || !validPasswordLen(*req.Password, 12, 256) {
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
	if req.Password.Set && !validPasswordLen(req.Password.Value, 12, 256) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}
