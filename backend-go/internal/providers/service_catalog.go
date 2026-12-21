package providers

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"path"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers/sqlcgen"
)

// GetCatalog returns the cached/persisted/builtin model pricing catalog filtered by q & provider.
func (s *Service) GetCatalog(ctx context.Context, q, providerFilter string) ModelCatalogSnapshot {
	snap := s.catalog.LoadSnapshot(ctx)
	ql := strings.ToLower(strings.TrimSpace(q))
	pf := strings.ToLower(strings.TrimSpace(providerFilter))
	if ql == "" && pf == "" {
		return *snap
	}
	filtered := make([]ModelCatalogEntry, 0, len(snap.Entries))
	for _, e := range snap.Entries {
		if pf != "" && !ProviderFilterMatches(e.Provider, pf) {
			continue
		}
		if ql != "" &&
			!strings.Contains(strings.ToLower(e.ID), ql) &&
			!strings.Contains(strings.ToLower(e.Name), ql) &&
			!strings.Contains(strings.ToLower(e.Provider), ql) {
			continue
		}
		filtered = append(filtered, e)
	}
	out := *snap
	out.Entries = filtered
	return out
}

// SyncCatalog fetches a remote pricing catalog and persists it to storage atomically under syncMu.
func (s *Service) SyncCatalog(ctx context.Context, source, customURL string) (ModelCatalogSyncSummary, error) {
	snap, err := s.catalog.SyncRemote(ctx, source, customURL)
	if err != nil {
		return ModelCatalogSyncSummary{}, err
	}
	return ModelCatalogSyncSummary{
		Source:       snap.Source,
		SourceURL:    snap.SourceURL,
		UpdatedAt:    snap.UpdatedAt,
		ModelCount:   snap.ModelCount,
		FallbackUsed: snap.FallbackUsed,
	}, nil
}

// SyncEnginesPricing refreshes stored provider inputCost/outputCost from the active catalog.
func (s *Service) SyncEnginesPricing(ctx context.Context, onlyZeroCost bool) (SyncEnginesPricingResponse, error) {
	snap := s.catalog.LoadSnapshot(ctx)
	res := SyncEnginesPricingResponse{Unmatched: []string{}}

	err := s.withTx(ctx, func(q *sqlcgen.Queries) error {
		all, err := q.ListAllProvidersByIDAsc(ctx)
		if err != nil {
			return err
		}
		for _, p := range all {
			if onlyZeroCost && (p.InputCost > 0 || p.OutputCost > 0) {
				continue
			}
			res.Checked++
			preferred := InferCatalogProviderFromURL(p.BaseUrl)
			matched := MatchModelCatalogEntry(p.Model, snap.Entries, preferred)
			if matched == nil || (matched.InputCost == 0 && matched.OutputCost == 0) {
				res.Unmatched = append(res.Unmatched, fmt.Sprintf("%s (%s)", p.Name, p.Model))
				continue
			}
			live, lockErr := q.LockProviderByID(ctx, p.ID)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					continue
				}
				return lockErr
			}
			if onlyZeroCost && (live.InputCost > 0 || live.OutputCost > 0) {
				continue
			}
			if live.InputCost != matched.InputCost || live.OutputCost != matched.OutputCost {
				if err := q.UpdateProviderPricing(ctx, sqlcgen.UpdateProviderPricingParams{
					ID:         live.ID,
					InputCost:  matched.InputCost,
					OutputCost: matched.OutputCost,
				}); err != nil {
					return err
				}
				res.Updated++
			}
		}
		return nil
	})
	return res, err
}

// DiscoverModels queries the upstream models endpoint (reusing a saved provider's key only on
// same origin + matching base path prefix + active owner) and falls back to catalog recommendations
// when unsupported or empty. Rate limit is enforced BEFORE any outbound DNS lookup.
func (s *Service) DiscoverModels(
	ctx context.Context,
	actor Actor,
	in DiscoverInput,
	takeLimit func(string) error,
) (DiscoverModelsResponse, error) {
	if takeLimit != nil {
		if err := takeLimit(actor.ID); err != nil {
			return DiscoverModelsResponse{}, err
		}
	}

	target, err := s.checkURL(ctx, in.BaseURL, actor.Role == "admin")
	if err != nil {
		return DiscoverModelsResponse{}, err
	}

	resolvedKey := strings.TrimSpace(in.APIKey)
	if resolvedKey == "" && in.ProviderID != "" {
		stored, getErr := s.queries.GetProviderByID(ctx, in.ProviderID)
		if getErr != nil {
			if db.IsNotFound(getErr) {
				return DiscoverModelsResponse{}, errNotFound("记录不存在")
			}
			return DiscoverModelsResponse{}, getErr
		}
		if stored.OwnerID != actor.ID && actor.Role != "admin" {
			return DiscoverModelsResponse{}, errForbidden("没有权限")
		}
		owner, ownerErr := s.queries.GetUserRoleAndStatus(ctx, stored.OwnerID)
		if ownerErr != nil {
			if db.IsNotFound(ownerErr) {
				return DiscoverModelsResponse{}, errConflict("没有可用的 AI 引擎")
			}
			return DiscoverModelsResponse{}, ownerErr
		}
		if owner.Disabled {
			return DiscoverModelsResponse{}, errConflict("没有可用的 AI 引擎")
		}
		storedURL, parseErr := url.Parse(strings.TrimSpace(stored.BaseUrl))
		if parseErr != nil || netguard.CanonicalOrigin(storedURL) != target.Origin || !sameOrSubBasePath(stored.BaseUrl, in.BaseURL) {
			return DiscoverModelsResponse{}, errBad("服务地址与已保存引擎不一致，为保护密钥安全请重新填写访问密钥")
		}
		plain, openErr := s.box.Open(stored.EncryptedKey, stored.ID)
		if openErr != nil {
			return DiscoverModelsResponse{}, errConflict("没有可用的 AI 引擎")
		}
		resolvedKey = plain
	}

	snap := s.catalog.LoadSnapshot(ctx)
	opts := s.netOpts
	opts.AllowPrivate = actor.Role == "admin"

	models, err := DiscoverUpstreamModels(ctx, in.API, in.BaseURL, resolvedKey, target, opts, snap.Entries)
	if err != nil {
		var derr *discoveryError
		if errors.As(err, &derr) {
			if derr.Code == discoveryErrAuth {
				return DiscoverModelsResponse{}, errBad("访问密钥无效或已过期，请核对后重试")
			}
			if derr.Code == discoveryErrUnsupported {
				return DiscoverModelsResponse{
					Models:  BuildCatalogFallbackModels(snap, in.API, in.BaseURL),
					Source:  "catalog_fallback",
					Warning: "当前服务未开放模型列表查询，已切换为定价目录推荐模型，您也可以直接手动输入模型标识。",
				}, nil
			}
			return DiscoverModelsResponse{}, errBadGateway(derr.Message)
		}
		return DiscoverModelsResponse{}, errBadGateway("无法连接至目标服务地址，请检查网络与地址配置")
	}

	if len(models) == 0 {
		return DiscoverModelsResponse{
			Models:  BuildCatalogFallbackModels(snap, in.API, in.BaseURL),
			Source:  "catalog_fallback",
			Warning: "上游服务返回空模型列表，已为您切换至定价目录推荐模型，也可直接手动输入模型标识。",
		}, nil
	}
	return DiscoverModelsResponse{
		Models: models,
		Source: "upstream",
	}, nil
}

func normalizedBasePath(raw string) (string, bool) {
	stripped := StripProviderEndpointSuffix(raw)
	u, err := url.Parse(stripped)
	if err != nil || u.Host == "" {
		return "", false
	}
	if u.Path == "" {
		return "/", true
	}
	cleaned := path.Clean("/" + u.Path)
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return cleaned, true
}

func sameOrSubBasePath(storedRaw, reqRaw string) bool {
	storedPath, ok1 := normalizedBasePath(storedRaw)
	reqPath, ok2 := normalizedBasePath(reqRaw)
	if !ok1 || !ok2 {
		return false
	}
	if storedPath == "/" {
		return strings.HasPrefix(reqPath, "/")
	}
	return reqPath == storedPath || strings.HasPrefix(reqPath, storedPath+"/")
}
