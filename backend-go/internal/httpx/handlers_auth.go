package httpx

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) error {
	var body LoginRequest
	if err := DecodeStrictJSON(w, r, AuthJSONBodyLimit, &body); err != nil {
		return err
	}
	username, password, err := body.Validate()
	if err != nil {
		return err
	}

	ipKey := "ip:" + ClientIP(r, s.cfg.TrustProxy)
	pairKey := ipKey + ":user:" + username
	if blocked, retry := s.loginPairFailLimiter.IsBlocked(pairKey); blocked {
		return ErrTooManyRequests("登录尝试太多", retry)
	}
	if blocked, retry := s.loginIPFailLimiter.IsBlocked(ipKey); blocked {
		return ErrTooManyRequests("登录尝试太多", retry)
	}
	if allowed, retry := s.loginIPBurstLimiter.Take(ipKey); !allowed {
		return ErrTooManyRequests("登录尝试太多", retry)
	}

	account, err := s.queries.GetUserByUsername(r.Context(), username)
	userFound := true
	if err != nil {
		if !db.IsNotFound(err) {
			return err
		}
		userFound = false
	}

	hashToCheck := s.dummyHash
	if userFound {
		hashToCheck = account.PasswordHash
	}
	passwordOK, err := crypto.VerifyPassword(password, hashToCheck)
	if err != nil {
		return err
	}
	if !userFound || account.Disabled || !passwordOK {
		s.loginPairFailLimiter.RecordFailure(pairKey)
		s.loginIPFailLimiter.RecordFailure(ipKey)
		return ErrUnauthorized("用户名或密码错误")
	}

	token, err := crypto.NewSessionToken()
	if err != nil {
		return err
	}
	now := s.nowFn()
	expiresAt := now.Add(time.Duration(crypto.SessionTTLSeconds) * time.Second)

	var liveUser sqlcgen.User
	err = db.WithTx(r.Context(), s.pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		live, lockErr := q.LockUserByID(r.Context(), account.ID)
		if lockErr != nil {
			if db.IsNotFound(lockErr) {
				s.loginPairFailLimiter.RecordFailure(pairKey)
				s.loginIPFailLimiter.RecordFailure(ipKey)
				return ErrUnauthorized("用户名或密码错误")
			}
			return lockErr
		}
		if live.Disabled || live.AuthVersion != account.AuthVersion || (live.TemporaryPasswordExpiresAt != nil && !live.TemporaryPasswordExpiresAt.After(s.nowFn())) {
			s.loginPairFailLimiter.RecordFailure(pairKey)
			s.loginIPFailLimiter.RecordFailure(ipKey)
			return ErrUnauthorized("用户名或密码错误")
		}
		if err := q.DeleteExpiredSessionsByUser(r.Context(), sqlcgen.DeleteExpiredSessionsByUserParams{
			UserID:    live.ID,
			ExpiresAt: now,
		}); err != nil {
			return err
		}
		if err := q.CreateSession(r.Context(), sqlcgen.CreateSessionParams{
			ID:          crypto.SessionID(token),
			UserID:      live.ID,
			AuthVersion: live.AuthVersion,
			ExpiresAt:   expiresAt,
		}); err != nil {
			return err
		}
		liveUser = live
		return nil
	})
	if err != nil {
		return err
	}

	s.loginPairFailLimiter.Reset(pairKey)
	s.SetSessionCookie(w, token)
	WriteJSON(w, http.StatusOK, UserViewFromModel(liveUser))
	return nil
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) error {
	if !s.cfg.AllowRegistration {
		return ErrForbidden("当前未开放自助注册")
	}
	var body RegisterRequest
	if err := DecodeStrictJSON(w, r, AuthJSONBodyLimit, &body); err != nil {
		return err
	}
	allowInviteField := s.cfg.TeacherInviteCode != ""
	username, password, classCode, inviteCode, err := body.Validate(allowInviteField)
	if err != nil {
		return err
	}

	ipKey := "ip:" + ClientIP(r, s.cfg.TrustProxy)
	if blocked, retry := s.registerIPFailLimiter.IsBlocked(ipKey); blocked {
		return ErrTooManyRequests("注册尝试过于频繁，请稍后重试", retry)
	}
	if allowed, retry := s.registerIPBurstLimiter.Take(ipKey); !allowed {
		return ErrTooManyRequests("注册尝试过于频繁，请稍后重试", retry)
	}
	if allowed, retry := s.registerUserLimiter.Take("register-user:" + username); !allowed {
		return ErrTooManyRequests("注册尝试过于频繁，请稍后重试", retry)
	}

	role := "student"
	if body.InviteCode.Set {
		gotSum := sha256.Sum256([]byte(inviteCode))
		wantSum := sha256.Sum256([]byte(s.cfg.TeacherInviteCode))
		if inviteCode == "" || subtle.ConstantTimeCompare(gotSum[:], wantSum[:]) != 1 {
			s.registerIPFailLimiter.RecordFailure(ipKey)
			return ErrBadRequest("教师邀请码无效")
		}
		role = "teacher"
		classCode = ""
	}

	var preClass *sqlcgen.Class
	if classCode != "" {
		cls, lookupErr := s.queries.GetClassByCode(r.Context(), classCode)
		if lookupErr != nil {
			if db.IsNotFound(lookupErr) {
				s.registerIPFailLimiter.RecordFailure(ipKey)
				return ErrBadRequest("班级码无效，请核对后重试")
			}
			return lookupErr
		}
		preClass = &cls
	}

	passwordHash, err := crypto.HashPassword(password)
	if err != nil {
		return err
	}
	token, err := crypto.NewSessionToken()
	if err != nil {
		return err
	}
	uid := uuid.NewString()
	now := s.nowFn()
	expiresAt := now.Add(time.Duration(crypto.SessionTTLSeconds) * time.Second)

	var createdUser sqlcgen.User
	var joinedClass *JoinedClassView

	err = db.WithTx(r.Context(), s.pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		var liveClass *sqlcgen.Class
		if preClass != nil {
			var cls sqlcgen.Class
			clsErr := tx.QueryRow(r.Context(),
				`SELECT id, owner_id, name, code, created_at FROM classes WHERE id = $1 FOR SHARE`,
				preClass.ID,
			).Scan(&cls.ID, &cls.OwnerID, &cls.Name, &cls.Code, &cls.CreatedAt)
			if clsErr != nil {
				if db.IsNotFound(clsErr) {
					s.registerIPFailLimiter.RecordFailure(ipKey)
					return ErrBadRequest("班级码无效，请核对后重试")
				}
				return clsErr
			}
			if cls.Code != classCode {
				s.registerIPFailLimiter.RecordFailure(ipKey)
				return ErrBadRequest("班级码无效，请核对后重试")
			}
			liveClass = &cls
		}

		if _, existsErr := q.GetUserByUsername(r.Context(), username); existsErr == nil {
			s.registerIPFailLimiter.RecordFailure(ipKey)
			return ErrConflict("该用户名已被占用")
		} else if !db.IsNotFound(existsErr) {
			return existsErr
		}

		u, createErr := q.CreateUser(r.Context(), sqlcgen.CreateUserParams{
			ID:           uid,
			Username:     username,
			Role:         role,
			PasswordHash: passwordHash,
			AuthVersion:  1,
			Disabled:     false,
			Prefs:        []byte(`{"locale":"zh-CN"}`),
			CreatedAt:    now,
		})
		if createErr != nil {
			if db.IsUniqueViolation(createErr) {
				s.registerIPFailLimiter.RecordFailure(ipKey)
				return ErrConflict("该用户名已被占用")
			}
			return createErr
		}

		if liveClass != nil {
			if err := q.CreateMembership(r.Context(), sqlcgen.CreateMembershipParams{
				ID:        uuid.NewString(),
				ClassID:   liveClass.ID,
				StudentID: uid,
				JoinedAt:  now,
			}); err != nil {
				if db.IsForeignKeyViolation(err) {
					return ErrConflict("班级不存在或已被删除")
				}
				return err
			}
			joinedClass = &JoinedClassView{
				ID:   liveClass.ID,
				Name: liveClass.Name,
				Code: liveClass.Code,
			}
		}

		if err := q.CreateSession(r.Context(), sqlcgen.CreateSessionParams{
			ID:          crypto.SessionID(token),
			UserID:      uid,
			AuthVersion: 1,
			ExpiresAt:   expiresAt,
		}); err != nil {
			return err
		}
		createdUser = u
		return nil
	})
	if err != nil {
		return err
	}

	s.SetSessionCookie(w, token)
	WriteJSON(w, http.StatusCreated, RegisterResponse{
		User:        UserViewFromModel(createdUser),
		JoinedClass: joinedClass,
	})
	return nil
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) error {
	if r.Body != nil {
		limited := http.MaxBytesReader(w, r.Body, AuthJSONBodyLimit)
		raw, err := io.ReadAll(limited)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				return maxErr
			}
			return ErrBadRequest("数据校验失败")
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 && isJSONContentType(r.Header.Get("Content-Type")) && !json.Valid(trimmed) {
			return ErrBadRequest("数据校验失败")
		}
	}

	for _, c := range r.CookiesNamed(crypto.SessionCookieName) {
		if c.Value == "" {
			continue
		}
		if err := s.queries.DeleteSessionByID(r.Context(), crypto.SessionID(c.Value)); err != nil {
			return err
		}
	}
	s.ClearSessionCookie(w)
	WriteJSON(w, http.StatusNoContent, nil)
	return nil
}
