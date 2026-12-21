package providers

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers/sqlcgen"
)

// Delete removes a provider and clears all referencing users.prefs keys in a single transaction
// using global lock order: providers -> users (id ASC), preventing deadlocks with PATCH /api/me/prefs.
func (s *Service) Delete(ctx context.Context, actor Actor, id string) error {
	return s.withTx(ctx, func(q *sqlcgen.Queries) error {
		p, err := q.LockProviderByID(ctx, id)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if p.OwnerID != actor.ID && actor.Role != "admin" {
			return errForbidden("没有权限")
		}

		userIDs, err := q.ListUserIDsReferencingProvider(ctx, p.ID)
		if err != nil {
			return err
		}
		for _, uid := range userIDs {
			u, lockErr := q.LockUserPrefsByID(ctx, uid)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					continue
				}
				return lockErr
			}
			nextPrefs, changed, stripErr := stripProviderFromUserPrefs(u.Prefs, p.ID)
			if stripErr != nil {
				return stripErr
			}
			if changed {
				if err := q.UpdateUserPrefs(ctx, sqlcgen.UpdateUserPrefsParams{
					ID:    u.ID,
					Prefs: nextPrefs,
				}); err != nil {
					return err
				}
			}
		}

		return q.DeleteProvider(ctx, p.ID)
	})
}

// TestConnection verifies connectivity against a saved provider and records auxiliary usage.
func (s *Service) TestConnection(ctx context.Context, actor Actor, id string) error {
	p, err := s.queries.GetProviderByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if !p.Shared && p.OwnerID != actor.ID && actor.Role != "admin" {
		return errForbidden("没有权限")
	}

	creator, err := s.queries.GetUserRoleAndStatus(ctx, p.OwnerID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if creator.Disabled {
		return errConflict("没有可用的 AI 引擎")
	}

	plainKey, err := s.box.Open(p.EncryptedKey, p.ID)
	if err != nil {
		return errConflict("没有可用的 AI 引擎")
	}

	call, err := ProbeProvider(ctx, ProbeTarget{
		API:        p.Api,
		BaseURL:    p.BaseUrl,
		Model:      p.Model,
		Thinking:   p.Thinking,
		APIKey:     plainKey,
		InputCost:  p.InputCost,
		OutputCost: p.OutputCost,
		Admin:      creator.Role == "admin",
	}, s.netOpts)
	if err != nil {
		return err
	}
	if s.recordAuxUse != nil {
		s.recordAuxUse(actor.ID, call)
	}
	return nil
}

func stripProviderFromUserPrefs(raw []byte, providerID string) ([]byte, bool, error) {
	if len(raw) == 0 {
		return raw, false, nil
	}
	var m map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil || m == nil {
		return raw, false, nil
	}
	changed := false
	for _, key := range []string{
		"providerId",
		"helperProviderId",
		"paperProviderId",
		"recheckProviderId",
		"embeddingProviderId",
	} {
		if v, ok := m[key].(string); ok && v == providerID {
			delete(m, key)
			changed = true
		}
	}
	if !changed {
		return raw, false, nil
	}
	encoded, err := json.Marshal(m)
	if err != nil {
		return nil, false, err
	}
	return encoded, true, nil
}
