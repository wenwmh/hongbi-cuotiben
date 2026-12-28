package httpx

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

const apiPrefix = "/api"

// Actor represents the authenticated user loaded from sessions + users.
type Actor struct {
	DisplayName        string
	MustChangePassword bool
	ID                 string
	Username           string
	Role               string
	PasswordHash       string
	AuthVersion        int32
	Disabled           bool
	Prefs              []byte
	CreatedAt          time.Time
}

func (a Actor) ToUserView() UserView {
	return UserView{
		ID:                 a.ID,
		Username:           a.Username,
		DisplayName:        a.DisplayName,
		MustChangePassword: a.MustChangePassword,
		Role:               a.Role,
		Prefs:              ParseUserPrefs(a.Prefs),
		Disabled:           a.Disabled,
		CreatedAt:          FormatTime(a.CreatedAt),
	}
}

// SetSessionCookie writes hongbi_session with exact attributes matching apps/api/src/index.ts.
func (s *Server) SetSessionCookie(w http.ResponseWriter, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     crypto.SessionCookieName,
		Value:    token,
		Path:     apiPrefix,
		MaxAge:   crypto.SessionTTLSeconds,
		HttpOnly: true,
		Secure:   s.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ClearSessionCookie clears hongbi_session across the /api cookie path.
func (s *Server) ClearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     crypto.SessionCookieName,
		Value:    "",
		Path:     apiPrefix,
		MaxAge:   -1,
		Expires:  time.Unix(0, 0).UTC(),
		HttpOnly: true,
		Secure:   s.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

// Authenticate validates hongbi_session cookie against PostgreSQL sessions + users in 1 query.
// Duplicate cookies with the same name fail closed with 401 to prevent cookie tossing ambiguity.
func (s *Server) Authenticate(r *http.Request) (Actor, error) {
	actor, err := s.sessionActor(r)
	if err == nil && actor.MustChangePassword {
		return Actor{}, ErrForbidden("请先修改临时密码")
	}
	return actor, err
}

// Only account introspection and password change can use a restricted session.
func (s *Server) sessionActor(r *http.Request) (Actor, error) {
	cookies := r.CookiesNamed(crypto.SessionCookieName)
	if len(cookies) != 1 || !crypto.IsValidSessionToken(cookies[0].Value) {
		return Actor{}, ErrUnauthorized("请登录")
	}

	row, err := s.queries.GetSessionWithUser(r.Context(), crypto.SessionID(cookies[0].Value))
	if err != nil {
		if db.IsNotFound(err) {
			return Actor{}, ErrUnauthorized("请登录")
		}
		return Actor{}, err
	}

	now := s.nowFn()
	if !row.ExpiresAt.After(now) || row.Disabled || row.SessionAuthVersion != row.UserAuthVersion {
		return Actor{}, ErrUnauthorized("请登录")
	}

	if until := row.TemporaryPasswordExpiresAt; until != nil && !until.After(now) {
		return Actor{}, ErrUnauthorized("临时密码已过期，请联系教师或管理员重置")
	}
	return Actor{
		DisplayName:        row.DisplayName,
		MustChangePassword: row.TemporaryPasswordExpiresAt != nil,
		ID:                 row.UserID,
		Username:           row.Username,
		Role:               row.Role,
		PasswordHash:       row.PasswordHash,
		AuthVersion:        row.UserAuthVersion,
		Disabled:           row.Disabled,
		Prefs:              row.Prefs,
		CreatedAt:          row.CreatedAt,
	}, nil
}

// RequireAdmin verifies the caller is authenticated and holds the admin role.
func (s *Server) RequireAdmin(r *http.Request) (Actor, error) {
	actor, err := s.Authenticate(r)
	if err != nil {
		return Actor{}, err
	}
	if actor.Role != "admin" {
		return Actor{}, ErrForbidden("没有权限")
	}
	return actor, nil
}

// Builtin prompt templates mirroring packages/pi-grader/src/prompts.ts.
var builtinPromptScopes = map[string]string{
	"builtin-grade-strict":     "grade",
	"builtin-grade-homework":   "grade",
	"builtin-extract-fidelity": "extract_paper",
}

func isBuiltinPromptID(id string) bool {
	_, ok := builtinPromptScopes[id]
	return ok
}

func promptScopeLabel(scope string) string {
	if scope == "grade" {
		return "批改口径"
	}
	return "试卷提取"
}

func validatePromptTemplateTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID, expectedScope, templateID string,
) error {
	if builtinScope, ok := builtinPromptScopes[templateID]; ok {
		if builtinScope != expectedScope {
			return ErrBadRequest(fmt.Sprintf(
				"所选模板适用于「%s」，与当前场景「%s」不匹配",
				promptScopeLabel(builtinScope),
				promptScopeLabel(expectedScope),
			))
		}
		return nil
	}

	tpl, err := q.LockPromptTemplateByID(ctx, templateID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrBadRequest("指定的 Prompt 模板不存在")
		}
		return err
	}
	if tpl.OwnerID != ownerID {
		return ErrForbidden("没有权限")
	}
	if tpl.Scope != expectedScope {
		return ErrBadRequest(fmt.Sprintf(
			"所选模板适用于「%s」，与当前场景「%s」不匹配",
			promptScopeLabel(tpl.Scope),
			promptScopeLabel(expectedScope),
		))
	}
	return nil
}
