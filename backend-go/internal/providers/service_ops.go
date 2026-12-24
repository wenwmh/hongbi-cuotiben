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

// TestConnection verifies text and optional 16x16 PNG vision connectivity against a saved provider,
// persists probe status + config fingerprint, and records auxiliary usage.
// Local DB/auth/config validation runs before consuming AI rate limit quota, and takeLimit
// executes before any outbound DNS lookup or HTTP request.
func (s *Service) TestConnection(
	ctx context.Context,
	actor Actor,
	id string,
	verifyVision *bool,
	takeLimit func(string) error,
) (TestProviderResponse, error) {
	p, err := s.queries.GetProviderByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return TestProviderResponse{}, errNotFound("记录不存在")
		}
		return TestProviderResponse{}, err
	}
	if !p.Shared && p.OwnerID != actor.ID && actor.Role != "admin" {
		return TestProviderResponse{}, errForbidden("没有权限")
	}

	creator, err := s.queries.GetUserRoleAndStatus(ctx, p.OwnerID)
	if err != nil {
		if db.IsNotFound(err) {
			return TestProviderResponse{}, errNotFound("记录不存在")
		}
		return TestProviderResponse{}, err
	}
	if creator.Disabled {
		return TestProviderResponse{}, errConflict("没有可用的 AI 引擎")
	}

	if err := validateProbeThinkingCapability(p.Thinking, p.Api, p.BaseUrl, p.Model); err != nil {
		return TestProviderResponse{}, err
	}

	plainKey, err := s.box.Open(p.EncryptedKey, p.ID)
	if err != nil {
		return TestProviderResponse{}, errConflict("没有可用的 AI 引擎")
	}

	if takeLimit != nil {
		if err := takeLimit(actor.ID); err != nil {
			return TestProviderResponse{}, err
		}
	}

	fp := ComputeConfigFingerprint(p.Api, p.BaseUrl, p.Model, sha256HexString(plainKey))
	target := ProbeTarget{
		API:        p.Api,
		BaseURL:    p.BaseUrl,
		Model:      p.Model,
		Thinking:   p.Thinking,
		APIKey:     plainKey,
		InputCost:  p.InputCost,
		OutputCost: p.OutputCost,
		Admin:      creator.Role == "admin",
	}

	call, err := ProbeProvider(ctx, target, s.netOpts)
	now := s.nowFn().UTC()
	if err != nil {
		_ = s.persistProbeResult(ctx, p.ID, "failed", now, false, nil, fp)
		return TestProviderResponse{}, err
	}
	if s.recordAuxUse != nil {
		s.recordAuxUse(actor.ID, call)
	}

	runVision := DefaultShouldVerifyVision(p.Api, p.BaseUrl, p.Model)
	explicitVision := false
	if verifyVision != nil {
		runVision = *verifyVision
		explicitVision = *verifyVision
	}

	res := TestProviderResponse{
		OK:         true,
		TextOK:     true,
		VisionOK:   nil,
		TestedAt:   now.Format(isoTimeMillis),
		ProbeStale: false,
	}

	if !runVision {
		_ = s.persistProbeResult(ctx, p.ID, "ok", now, false, nil, fp)
		return res, nil
	}

	vCall, vErr := ProbeProviderVision(ctx, target, s.netOpts)
	vNow := s.nowFn().UTC()
	res.TestedAt = vNow.Format(isoTimeMillis)
	if vErr != nil {
		vFalse := false
		res.VisionOK = &vFalse
		res.VisionError = vErr.Error()
		if explicitVision || DefaultShouldVerifyVision(p.Api, p.BaseUrl, p.Model) {
			res.OK = false
		}
		_ = s.persistProbeResult(ctx, p.ID, "vision_failed", vNow, false, &vNow, fp)
		return res, nil
	}
	if s.recordAuxUse != nil {
		s.recordAuxUse(actor.ID, vCall)
	}
	vTrue := true
	res.VisionOK = &vTrue
	_ = s.persistProbeResult(ctx, p.ID, "ok", vNow, true, &vNow, fp)
	return res, nil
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
