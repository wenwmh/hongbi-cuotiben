package providers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	catalogStorageKey     = "catalog/model-pricing.json"
	catalogCacheTTL       = 24 * time.Hour
	catalogMaxBytes       = 25 * 1024 * 1024
	defaultCatalogTimeout = 15 * time.Second
)

var PricingCatalogPresets = map[string]string{
	SourceModelsDev:  "https://models.dev/api.json",
	SourceOpenRouter: "https://openrouter.ai/api/v1/models",
	SourceLiteLLM:    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
}

var pricingCatalogSourceLabels = map[string]string{
	SourceModelsDev:  "models.dev",
	SourceOpenRouter: "openrouter",
	SourceLiteLLM:    "litellm",
	SourceCustom:     "custom",
}

// CatalogStore manages cached/persisted model pricing snapshots and remote catalog fetches.
type CatalogStore struct {
	mu       sync.RWMutex
	cached   *ModelCatalogSnapshot
	loadedAt time.Time
	store    storage.Store
	nowFn    func() time.Time
	netOpts  netguard.Options
}

func NewCatalogStore(store storage.Store, nowFn func() time.Time, netOpts netguard.Options) *CatalogStore {
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	return &CatalogStore{store: store, nowFn: nowFn, netOpts: netOpts}
}

func (c *CatalogStore) LoadSnapshot(ctx context.Context) *ModelCatalogSnapshot {
	c.mu.RLock()
	if c.cached != nil && c.nowFn().Sub(c.loadedAt) < catalogCacheTTL {
		snap := c.cached
		c.mu.RUnlock()
		return snap
	}
	c.mu.RUnlock()

	if c.store != nil {
		if raw, err := c.store.Get(ctx, catalogStorageKey, catalogMaxBytes); err == nil {
			var parsed ModelCatalogSnapshot
			if err := json.Unmarshal(raw, &parsed); err == nil && len(parsed.Entries) > 0 && ValidCatalogSource(parsed.Source) {
				c.mu.Lock()
				c.cached = &parsed
				c.loadedAt = c.nowFn()
				c.mu.Unlock()
				return &parsed
			}
		}
	}

	entries := BuildBuiltinCatalogEntries()
	fallback := &ModelCatalogSnapshot{
		Source:       SourceModelsDev,
		SourceURL:    PricingCatalogPresets[SourceModelsDev],
		UpdatedAt:    c.nowFn().UTC().Format(isoTimeMillis),
		ModelCount:   len(entries),
		FallbackUsed: true,
		Entries:      entries,
	}
	c.mu.Lock()
	c.cached = fallback
	c.loadedAt = c.nowFn()
	c.mu.Unlock()
	return fallback
}

func (c *CatalogStore) PersistSnapshot(ctx context.Context, snap *ModelCatalogSnapshot) error {
	if c.store != nil {
		payload, err := json.Marshal(snap)
		if err != nil {
			return err
		}
		if err := c.store.Put(ctx, catalogStorageKey, payload); err != nil {
			return err
		}
	}
	c.mu.Lock()
	c.cached = snap
	c.loadedAt = c.nowFn()
	c.mu.Unlock()
	return nil
}

// FetchRemoteCatalog fetches and parses a remote pricing catalog through netguard SSRF protection.
func (c *CatalogStore) FetchRemoteCatalog(ctx context.Context, source, customURL string) (*ModelCatalogSnapshot, error) {
	targetURL := strings.TrimSpace(customURL)
	if source != SourceCustom {
		targetURL = PricingCatalogPresets[source]
	}
	if targetURL == "" {
		return nil, errBad("选择自定义 JSON 数据源时，请填写目标地址")
	}

	opts := c.netOpts
	opts.AllowPrivate = source == SourceCustom
	opts.Timeout = defaultCatalogTimeout

	target, err := netguard.CheckProviderURL(ctx, targetURL, opts)
	if err != nil {
		var uerr *netguard.ProviderURLError
		if errors.As(err, &uerr) {
			return nil, errBad(uerr.Message)
		}
		return nil, errBad("AI 引擎服务地址不可用或不符合网络安全规则")
	}

	client := netguard.NewPinnedClient(target, opts)
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, errBad("请填写有效的自定义定价 JSON 地址")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Hongbi-PricingCatalog/1.0")

	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errBadGateway("拉取定价目录超时（>15 秒），请稍后重试或切换其他数据源")
		}
		return nil, errBadGateway("拉取定价目录失败，请检查目标地址是否可访问")
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errBadGateway(fmt.Sprintf("拉取定价目录失败（HTTP %d），请检查目标地址是否可访问", resp.StatusCode))
	}

	rawBytes, err := netguard.ReadBounded(resp.Body, resp.ContentLength, catalogMaxBytes)
	if err != nil {
		if errors.Is(err, netguard.ErrResponseTooLarge) {
			return nil, errBadGateway("定价目录文件体积超出 25MB 安全上限")
		}
		return nil, errBadGateway("拉取定价目录失败，请稍后重试")
	}

	var parsed any
	if err := json.Unmarshal(rawBytes, &parsed); err != nil {
		return nil, errBadGateway("目标地址返回的不是合法 JSON 格式，无法解析模型定价目录")
	}

	label := pricingCatalogSourceLabels[source]
	entries := ParsePricingCatalogJSON(parsed, label)
	if len(entries) == 0 {
		return nil, errBadGateway("未从该 JSON 中解析出任何模型定价条目，请确认格式符合 models.dev / OpenRouter / LiteLLM / New API 规范")
	}
	compacted := make([]ModelCatalogEntry, len(entries))
	for i, e := range entries {
		compacted[i] = CompactCatalogEntry(e)
	}

	return &ModelCatalogSnapshot{
		Source:       source,
		SourceURL:    targetURL,
		UpdatedAt:    c.nowFn().UTC().Format(isoTimeMillis),
		ModelCount:   len(compacted),
		FallbackUsed: false,
		Entries:      compacted,
	}, nil
}
