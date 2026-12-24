package httpx

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

// ActivateStudentRequest matches POST /api/auth/activate-student request body (#118).
type ActivateStudentRequest struct {
	Username       *string `json:"username"`
	ActivationCode *string `json:"activationCode"`
	Password       *string `json:"password"`
}

func (req *ActivateStudentRequest) Validate() (username, activationCode, password string, err error) {
	if req.Username == nil || req.ActivationCode == nil || req.Password == nil {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	u, ok := NormalizeUsername(*req.Username)
	if !ok {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	code := strings.TrimSpace(*req.ActivationCode)
	if len(code) < 6 || len(code) > 128 {
		return "", "", "", ErrBadRequest("数据校验失败")
	}
	for _, r := range code {
		if r <= 0x20 || r >= 0x7f {
			return "", "", "", ErrBadRequest("数据校验失败")
		}
	}
	if !validPasswordLen(*req.Password, 12, 256) {
		return "", "", "", ErrBadRequest("密码长度需为 12 至 256 个字符")
	}
	return u, code, *req.Password, nil
}

// ActivateStudentResponse satisfies both {user: UserView, joinedClass?: ...} (matching /auth/register)
// and top-level UserView fields (matching /auth/login) for seamless frontend integration (#118).
type ActivateStudentResponse struct {
	UserView
	User        UserView         `json:"user"`
	JoinedClass *JoinedClassView `json:"joinedClass"`
}

func sha256ActivationCodeHex(code string) string {
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:])
}

func (s *Server) handleActivateStudent(w http.ResponseWriter, r *http.Request) error {
	var body ActivateStudentRequest
	if err := DecodeStrictJSON(w, r, AuthJSONBodyLimit, &body); err != nil {
		return err
	}
	username, activationCode, password, err := body.Validate()
	if err != nil {
		return err
	}

	ipKey := "ip:" + ClientIP(r, s.cfg.TrustProxy)
	pairKey := ipKey + ":activate:" + username
	if blocked, retry := s.loginPairFailLimiter.IsBlocked(pairKey); blocked {
		return ErrTooManyRequests("激活尝试过于频繁，请稍后重试", retry)
	}
	if blocked, retry := s.loginIPFailLimiter.IsBlocked(ipKey); blocked {
		return ErrTooManyRequests("激活尝试过于频繁，请稍后重试", retry)
	}
	if allowed, retry := s.loginIPBurstLimiter.Take(ipKey); !allowed {
		return ErrTooManyRequests("激活尝试过于频繁，请稍后重试", retry)
	}

	recordFail := func() error {
		s.loginPairFailLimiter.RecordFailure(pairKey)
		s.loginIPFailLimiter.RecordFailure(ipKey)
		return ErrBadRequest("激活码无效、已使用或已过期")
	}

	tokenHash := sha256ActivationCodeHex(activationCode)
	passwordHash, err := crypto.HashPassword(password)
	if err != nil {
		return err
	}
	sessionToken, err := crypto.NewSessionToken()
	if err != nil {
		return err
	}
	now := s.nowFn()
	sessionExpiresAt := now.Add(time.Duration(crypto.SessionTTLSeconds) * time.Second)

	var activatedUser sqlcgen.User
	var joinedClass *JoinedClassView

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	q := sqlcgen.New(tx)

	// 1. Lookup and lock user row first (global lock order: users -> student_activation_tokens -> sessions).
	account, err := q.GetUserByUsername(r.Context(), username)
	if err != nil {
		if db.IsNotFound(err) {
			return recordFail()
		}
		return err
	}
	liveUser, err := q.LockUserByID(r.Context(), account.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return recordFail()
		}
		return err
	}
	if liveUser.Disabled || liveUser.Role != "student" {
		return recordFail()
	}

	// 2. Lock matching activation token by SHA-256 hash and verify ownership, unused state, and expiry.
	var (
		tokID      string
		tokUserID  string
		tokClassID *string
		tokExpires time.Time
		tokUsedAt  *time.Time
	)
	err = tx.QueryRow(r.Context(), `
		SELECT id, user_id, class_id, expires_at, used_at
		FROM student_activation_tokens
		WHERE token_hash = $1
		FOR UPDATE`,
		tokenHash,
	).Scan(&tokID, &tokUserID, &tokClassID, &tokExpires, &tokUsedAt)
	if err != nil {
		if db.IsNotFound(err) {
			return recordFail()
		}
		return err
	}
	if tokUserID != liveUser.ID || tokUsedAt != nil || !tokExpires.After(now) {
		return recordFail()
	}

	// 3. Consume this token (and retire any other unused activation tokens for this student),
	// update password_hash, bump auth_version, ensure membership, and issue fresh session cookie.
	cmdTag, err := tx.Exec(r.Context(), `
		UPDATE student_activation_tokens
		SET used_at = $2
		WHERE id = $1 AND used_at IS NULL`,
		tokID, now,
	)
	if err != nil {
		return err
	}
	if cmdTag.RowsAffected() != 1 {
		return recordFail()
	}
	if _, err := tx.Exec(r.Context(), `
		UPDATE student_activation_tokens
		SET used_at = $2
		WHERE user_id = $1 AND used_at IS NULL`,
		liveUser.ID, now,
	); err != nil {
		return err
	}

	if tokClassID != nil && *tokClassID != "" {
		var cls sqlcgen.Class
		if clsErr := tx.QueryRow(r.Context(),
			`SELECT id, owner_id, name, code, created_at FROM classes WHERE id = $1`,
			*tokClassID,
		).Scan(&cls.ID, &cls.OwnerID, &cls.Name, &cls.Code, &cls.CreatedAt); clsErr == nil {
			if _, mErr := tx.Exec(r.Context(), `
				INSERT INTO memberships (id, class_id, student_id, joined_at)
				VALUES ($1, $2, $3, $4)
				ON CONFLICT (class_id, student_id) DO NOTHING`,
				uuid.NewString(), cls.ID, liveUser.ID, now,
			); mErr != nil {
				return mErr
			}
			joinedClass = &JoinedClassView{
				ID:   cls.ID,
				Name: cls.Name,
				Code: cls.Code,
			}
		}
	}

	nextAuthVer := liveUser.AuthVersion + 1
	updated, err := q.UpdateUserAdminFields(r.Context(), sqlcgen.UpdateUserAdminFieldsParams{
		ID:           liveUser.ID,
		Role:         liveUser.Role,
		Disabled:     false,
		PasswordHash: passwordHash,
		AuthVersion:  nextAuthVer,
	})
	if err != nil {
		return err
	}
	if err := q.DeleteAllSessionsByUser(r.Context(), liveUser.ID); err != nil {
		return err
	}
	if err := q.CreateSession(r.Context(), sqlcgen.CreateSessionParams{
		ID:          crypto.SessionID(sessionToken),
		UserID:      liveUser.ID,
		AuthVersion: nextAuthVer,
		ExpiresAt:   sessionExpiresAt,
	}); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	activatedUser = updated

	s.loginPairFailLimiter.Reset(pairKey)
	s.SetSessionCookie(w, sessionToken)
	uv := UserViewFromModel(activatedUser)
	WriteJSON(w, http.StatusOK, ActivateStudentResponse{
		UserView:    uv,
		User:        uv,
		JoinedClass: joinedClass,
	})
	return nil
}
