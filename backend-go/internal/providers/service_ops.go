package providers

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers/sqlcgen"
)

// Delete removes a provider and clears referencing batches and users.prefs keys in a single transaction
// using global lock order: providers -> batches (id COLLATE "C" ASC) -> users (id COLLATE "C" ASC),
// preventing deadlocks with DELETE /api/prompt-templates/:id and PATCH /api/me/prefs.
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

		// 1. Lock and clear matching batches in ascending C-collation ID order BEFORE locking users,
		// so DeleteProvider's FK ON DELETE SET NULL trigger hits 0 rows.
		batchIDs, err := q.ListBatchIDsByProvider(ctx, &p.ID)
		if err != nil {
			return err
		}
		for _, bid := range batchIDs {
			b, lockErr := q.LockBatchByID(ctx, bid)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					continue
				}
				return lockErr
			}
			if b.ProviderID != nil && *b.ProviderID == p.ID {
				if err := q.ClearBatchProvider(ctx, b.ID); err != nil {
					return err
				}
			}
		}

		// 2. Lock referencing users in ascending C-collation ID order and strip stale prefs.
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
// Local DB/auth/config validation runs before consuming AI rate limit quota, and takeLimit
// executes before any outbound DNS lookup or HTTP request.
func (s *Service) TestConnection(ctx context.Context, actor Actor, id string, takeLimit func(string) error) error {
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

	if err := validateProbeThinkingCapability(p.Thinking, p.Api, p.BaseUrl, p.Model); err != nil {
		return err
	}

	plainKey, err := s.box.Open(p.EncryptedKey, p.ID)
	if err != nil {
		return errConflict("没有可用的 AI 引擎")
	}

	if takeLimit != nil {
		if err := takeLimit(actor.ID); err != nil {
			return err
		}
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

func validateProbeThinkingCapability(thinking, api, baseURL, model string) error {
	if thinking != ThinkingMax {
		return nil
	}
	capRes := GetMaxThinkingCapability(api, baseURL, model)
	if !capRes.SupportsMax {
		return errBad(MaxThinkingUnavailableMsg)
	}
	if containsStr(capRes.RestrictedTasks, ThinkingLow) {
		return errBad("当前引擎没有符合此任务推理上限的档位，已停止请求。请改用支持该档位的模型。")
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
