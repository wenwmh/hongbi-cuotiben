package httpx

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

func (s *Server) handleGetMe(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.sessionActor(r)
	if err != nil {
		return err
	}
	WriteJSON(w, http.StatusOK, actor.ToUserView())
	return nil
}

func (s *Server) handlePatchPassword(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.sessionActor(r)
	if err != nil {
		return err
	}
	var body PasswordPatchRequest
	if err := DecodeStrictJSON(w, r, DefaultJSONBodyLimit, &body); err != nil {
		return err
	}
	oldPass, newPass, err := body.Validate()
	if err != nil {
		return err
	}

	ok, err := crypto.VerifyPassword(oldPass, actor.PasswordHash)
	if err != nil {
		return err
	}
	if !ok {
		return ErrUnauthorized("原密码不正确")
	}

	if actor.MustChangePassword && oldPass == newPass {
		return ErrBadRequest("正式密码须与临时密码不同")
	}
	nextHash, err := crypto.HashPassword(newPass)
	if err != nil {
		return err
	}
	token, err := crypto.NewSessionToken()
	if err != nil {
		return err
	}
	now := s.nowFn()
	expiresAt := now.Add(time.Duration(crypto.SessionTTLSeconds) * time.Second)

	err = db.WithTx(r.Context(), s.pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		live, lockErr := q.LockUserByID(r.Context(), actor.ID)
		if lockErr != nil {
			return lockErr
		}
		if (live.TemporaryPasswordExpiresAt != nil && !live.TemporaryPasswordExpiresAt.After(s.nowFn())) || live.Disabled || live.AuthVersion != actor.AuthVersion || live.PasswordHash != actor.PasswordHash {
			return ErrConflict("账号安全状态已变更，请重新登录后再修改密码")
		}
		nextVersion := live.AuthVersion + 1
		if _, err := q.UpdateUserPasswordAndVersion(r.Context(), sqlcgen.UpdateUserPasswordAndVersionParams{
			ID:           live.ID,
			PasswordHash: nextHash,
			AuthVersion:  nextVersion,
		}); err != nil {
			return err
		}
		if err := q.DeleteAllSessionsByUser(r.Context(), live.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(r.Context(),
			`UPDATE student_activation_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
			live.ID, now,
		); err != nil {
			return err
		}
		return q.CreateSession(r.Context(), sqlcgen.CreateSessionParams{
			ID:          crypto.SessionID(token),
			UserID:      live.ID,
			AuthVersion: nextVersion,
			ExpiresAt:   expiresAt,
		})
	})
	if err != nil {
		return err
	}

	s.SetSessionCookie(w, token)
	WriteJSON(w, http.StatusOK, OKResponse{OK: true})
	return nil
}

// handlePatchPrefs validates providers, prompt templates, and updates users.prefs in one
// atomic PostgreSQL transaction using global lock order: providers -> prompt_templates -> users
// (eliminating the Track 2 P1-10 TOCTOU race with DELETE /api/providers/:id).
func (s *Server) handlePatchPrefs(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.Authenticate(r)
	if err != nil {
		return err
	}
	var body PrefsPatchRequest
	if err := DecodeStrictJSON(w, r, DefaultJSONBodyLimit, &body); err != nil {
		return err
	}
	if err := body.Validate(); err != nil {
		return err
	}

	providerIDs := collectUniqueIDs(
		body.ProviderID,
		body.PaperProviderID,
		body.HelperProviderID,
		body.RecheckProviderID,
		body.EmbeddingProviderID,
	)
	customPromptIDs := collectCustomPromptIDs(
		body.DefaultGradePromptID,
		body.DefaultExtractPromptID,
	)

	var saved sqlcgen.User
	err = db.WithTx(r.Context(), s.pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		// 1. Lock and validate all referenced providers in ascending ID order.
		for _, pid := range providerIDs {
			if err := s.lockAndValidateProviderTx(r.Context(), q, actor.ID, pid); err != nil {
				return err
			}
		}

		// 2. Pre-lock custom prompt templates in ascending ID order to prevent AB-BA deadlocks.
		for _, tid := range customPromptIDs {
			if _, lockErr := q.LockPromptTemplateByID(r.Context(), tid); lockErr != nil && !db.IsNotFound(lockErr) {
				return lockErr
			}
		}
		if body.DefaultGradePromptID.Set && body.DefaultGradePromptID.Value != nil {
			if err := validatePromptTemplateTx(r.Context(), q, actor.ID, "grade", *body.DefaultGradePromptID.Value); err != nil {
				return err
			}
		}
		if body.DefaultExtractPromptID.Set && body.DefaultExtractPromptID.Value != nil {
			if err := validatePromptTemplateTx(r.Context(), q, actor.ID, "extract_paper", *body.DefaultExtractPromptID.Value); err != nil {
				return err
			}
		}

		// 3. Lock the user row last, re-verify live status, and atomically apply JSONB preference patch.
		live, lockErr := q.LockUserByID(r.Context(), actor.ID)
		if lockErr != nil {
			return lockErr
		}
		if (live.TemporaryPasswordExpiresAt != nil && !live.TemporaryPasswordExpiresAt.After(s.nowFn())) || live.Disabled || live.AuthVersion != actor.AuthVersion {
			return ErrUnauthorized("请登录")
		}
		nextRaw, mergeErr := mergeUserPrefsJSON(live.Prefs, &body)
		if mergeErr != nil {
			return mergeErr
		}
		updated, updErr := q.UpdateUserPrefs(r.Context(), sqlcgen.UpdateUserPrefsParams{
			ID:    live.ID,
			Prefs: nextRaw,
		})
		if updErr != nil {
			return updErr
		}
		saved = updated
		return nil
	})
	if err != nil {
		return err
	}

	WriteJSON(w, http.StatusOK, UserViewFromModel(saved))
	return nil
}

func (s *Server) lockAndValidateProviderTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	actorID, providerID string,
) error {
	p, err := q.LockProviderByID(ctx, providerID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrConflict("没有可用的 AI 引擎")
		}
		return err
	}
	if p.OwnerID != actorID && !p.Shared {
		return ErrConflict("没有可用的 AI 引擎")
	}
	creator, err := q.GetProviderCreatorStatus(ctx, p.OwnerID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrConflict("没有可用的 AI 引擎")
		}
		return err
	}
	if creator.Disabled {
		return ErrConflict("没有可用的 AI 引擎")
	}
	if _, err := s.box.Open(p.EncryptedKey, p.ID); err != nil {
		return ErrConflict("没有可用的 AI 引擎")
	}
	return nil
}

func collectUniqueIDs(fields ...OptionalNullableString) []string {
	seen := make(map[string]struct{}, len(fields))
	var ids []string
	for _, f := range fields {
		if f.Set && f.Value != nil && *f.Value != "" {
			if _, ok := seen[*f.Value]; !ok {
				seen[*f.Value] = struct{}{}
				ids = append(ids, *f.Value)
			}
		}
	}
	sort.Strings(ids)
	return ids
}

func collectCustomPromptIDs(fields ...OptionalNullableString) []string {
	ids := collectUniqueIDs(fields...)
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if !isBuiltinPromptID(id) {
			out = append(out, id)
		}
	}
	return out
}

func mergeUserPrefsJSON(existing []byte, patch *PrefsPatchRequest) ([]byte, error) {
	var m map[string]any
	if len(existing) > 0 {
		dec := json.NewDecoder(bytes.NewReader(existing))
		dec.UseNumber()
		_ = dec.Decode(&m)
	}
	if m == nil {
		m = make(map[string]any)
	}
	if patch.Locale.Set {
		m["locale"] = patch.Locale.Value
	}
	if patch.EmbeddingMode.Set {
		m["embeddingMode"] = patch.EmbeddingMode.Value
	}
	if patch.DefaultHighRes.Set {
		m["defaultHighRes"] = patch.DefaultHighRes.Value
	}
	if patch.DefaultSolveBeforeGrade.Set {
		m["defaultSolveBeforeGrade"] = patch.DefaultSolveBeforeGrade.Value
	}
	if patch.DefaultRecheckMode.Set {
		m["defaultRecheckMode"] = patch.DefaultRecheckMode.Value
	}

	nullablePairs := []struct {
		key   string
		field OptionalNullableString
	}{
		{"providerId", patch.ProviderID},
		{"paperProviderId", patch.PaperProviderID},
		{"helperProviderId", patch.HelperProviderID},
		{"recheckProviderId", patch.RecheckProviderID},
		{"embeddingProviderId", patch.EmbeddingProviderID},
		{"defaultGradePromptId", patch.DefaultGradePromptID},
		{"defaultExtractPromptId", patch.DefaultExtractPromptID},
	}
	for _, item := range nullablePairs {
		if !item.field.Set {
			continue
		}
		if item.field.Value == nil {
			delete(m, item.key)
		} else {
			m[item.key] = *item.field.Value
		}
	}
	return json.Marshal(m)
}
