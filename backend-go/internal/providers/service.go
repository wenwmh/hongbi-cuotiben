package providers

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// CreateInput holds validated fields for creating a provider.
type CreateInput struct {
	Name           string
	API            string
	BaseURL        string
	Model          string
	Thinking       string
	EmbeddingModel *string
	Shared         bool
	InputCost      float64
	OutputCost     float64
	APIKey         string
}

// PatchInput holds optional updates for a provider.
type PatchInput struct {
	Name              *string
	API               *string
	BaseURL           *string
	Model             *string
	Thinking          *string
	HasEmbeddingModel bool
	EmbeddingModel    *string
	Shared            *bool
	InputCost         *float64
	OutputCost        *float64
	APIKey            *string
}

// DiscoverInput holds validated fields for POST /api/providers/discover-models.
type DiscoverInput struct {
	API        string
	BaseURL    string
	APIKey     string
	ProviderID string
}

// EmbeddingProbe validates native output through the same gateway used by the indexer.
type EmbeddingProbe func(ctx context.Context, api, base, model, key string, admin bool) error

// ServiceOptions configures optional test hooks and dependencies for providers.Service.
type ServiceOptions struct {
	ProbeEmbedding EmbeddingProbe
	Pool           *pgxpool.Pool
	Box            *crypto.SecretBox
	Storage        storage.Store
	NowFunc        func() time.Time
	NetOpts        netguard.Options
	RecordAuxUse   func(ownerID string, call AuxCall)
}

// Service implements AI provider CRUD, secret encryption, probing, discovery, and catalog sync.
type Service struct {
	probeEmbedding EmbeddingProbe
	pool           *pgxpool.Pool
	queries        *sqlcgen.Queries
	box            *crypto.SecretBox
	catalog        *CatalogStore
	nowFn          func() time.Time
	netOpts        netguard.Options
	recordAuxUse   func(ownerID string, call AuxCall)
}

// NewService constructs a Service.
func NewService(opts ServiceOptions) *Service {
	nowFn := opts.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	return &Service{
		probeEmbedding: opts.ProbeEmbedding,
		pool:           opts.Pool,
		queries:        sqlcgen.New(opts.Pool),
		box:            opts.Box,
		catalog:        NewCatalogStore(opts.Storage, nowFn, opts.NetOpts),
		nowFn:          nowFn,
		netOpts:        opts.NetOpts,
		recordAuxUse:   opts.RecordAuxUse,
	}
}

func toProviderView(p sqlcgen.Provider) ProviderView {
	return ProviderView{
		ID:             p.ID,
		OwnerID:        p.OwnerID,
		Name:           p.Name,
		API:            p.Api,
		BaseURL:        p.BaseUrl,
		Model:          p.Model,
		Thinking:       p.Thinking,
		EmbeddingModel: p.EmbeddingModel,
		Shared:         p.Shared,
		InputCost:      p.InputCost,
		OutputCost:     p.OutputCost,
		CreatedAt:      p.CreatedAt.UTC().Format(isoTimeMillis),
		HasAPIKey:      strings.TrimSpace(p.EncryptedKey) != "",
	}
}

func (s *Service) checkURL(ctx context.Context, rawURL string, allowPrivate bool) (*netguard.ValidatedTarget, error) {
	opts := s.netOpts
	opts.AllowPrivate = allowPrivate
	target, err := netguard.CheckProviderURL(ctx, rawURL, opts)
	if err != nil {
		var uerr *netguard.ProviderURLError
		if errors.As(err, &uerr) {
			return nil, errBad(uerr.Message)
		}
		return nil, errBad("AI 引擎服务地址不可用或不符合网络安全规则")
	}
	return target, nil
}

// List returns all providers visible to actor (all for admin; owned + shared for teacher).
func (s *Service) List(ctx context.Context, actor Actor) ([]ProviderView, error) {
	var rows []sqlcgen.Provider
	var err error
	if actor.Role == "admin" {
		rows, err = s.queries.ListAllProviders(ctx)
	} else {
		rows, err = s.queries.ListVisibleProviders(ctx, actor.ID)
	}
	if err != nil {
		return nil, err
	}
	out, err := s.enrichProviderViews(ctx, rows)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Get returns a single provider if shared or owned by actor (or caller is admin).
func (s *Service) Get(ctx context.Context, actor Actor, id string) (ProviderView, error) {
	p, err := s.queries.GetProviderByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return ProviderView{}, errNotFound("记录不存在")
		}
		return ProviderView{}, err
	}
	if !p.Shared && p.OwnerID != actor.ID && actor.Role != "admin" {
		return ProviderView{}, errForbidden("没有权限")
	}
	views, err := s.enrichProviderViews(ctx, []sqlcgen.Provider{p})
	if err != nil {
		return ProviderView{}, err
	}
	return views[0], nil
}

// Create validates SSRF, max thinking capability, encrypts apiKey via SecretBox(AAD=id), and inserts.
func (s *Service) Create(ctx context.Context, actor Actor, in CreateInput) (ProviderView, error) {
	if in.Shared && actor.Role != "admin" {
		return ProviderView{}, errForbidden("没有权限")
	}
	if in.Thinking == ThinkingMax && !SupportsMaxThinking(in.API, in.BaseURL, in.Model) {
		return ProviderView{}, errBad(MaxThinkingUnavailableMsg)
	}
	if _, err := s.checkURL(ctx, in.BaseURL, actor.Role == "admin"); err != nil {
		return ProviderView{}, err
	}

	if in.EmbeddingModel != nil {
		if err := s.validateEmbedding(ctx, in.API, in.BaseURL, *in.EmbeddingModel, in.APIKey, actor.Role == "admin"); err != nil {
			return ProviderView{}, err
		}
	}
	pid := uuid.NewString()
	sealed, err := s.box.Seal(in.APIKey, pid)
	if err != nil {
		return ProviderView{}, fmt.Errorf("seal provider api key: %w", err)
	}
	row, err := s.queries.CreateProvider(ctx, sqlcgen.CreateProviderParams{
		ID:             pid,
		OwnerID:        actor.ID,
		Name:           in.Name,
		Api:            in.API,
		BaseUrl:        in.BaseURL,
		Model:          in.Model,
		Thinking:       in.Thinking,
		EmbeddingModel: in.EmbeddingModel,
		EncryptedKey:   sealed,
		Shared:         in.Shared,
		InputCost:      in.InputCost,
		OutputCost:     in.OutputCost,
		CreatedAt:      s.nowFn().UTC().Truncate(time.Millisecond),
	})
	if err != nil {
		return ProviderView{}, err
	}
	return toProviderView(row), nil
}

// Patch updates a provider atomically under FOR UPDATE lock, validating SSRF & effective max thinking.
func (s *Service) Patch(ctx context.Context, actor Actor, id string, patch PatchInput) (ProviderView, error) {
	existing, err := s.queries.GetProviderByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return ProviderView{}, errNotFound("记录不存在")
		}
		return ProviderView{}, err
	}
	if existing.OwnerID != actor.ID && actor.Role != "admin" {
		return ProviderView{}, errForbidden("没有权限")
	}
	if patch.Shared != nil && *patch.Shared != existing.Shared && actor.Role != "admin" {
		return ProviderView{}, errForbidden("没有权限")
	}
	if patch.BaseURL != nil {
		ownerIsAdmin := false
		if u, uErr := s.queries.GetUserRoleAndStatus(ctx, existing.OwnerID); uErr == nil && u.Role == "admin" {
			ownerIsAdmin = true
		}
		if _, err := s.checkURL(ctx, *patch.BaseURL, ownerIsAdmin); err != nil {
			return ProviderView{}, err
		}
	}

	check := patch.HasEmbeddingModel || patch.API != nil || patch.APIKey != nil || patch.BaseURL != nil
	if check {
		next := existing
		if patch.HasEmbeddingModel {
			next.EmbeddingModel = patch.EmbeddingModel
		}
		if patch.API != nil {
			next.Api = *patch.API
		}
		if patch.BaseURL != nil {
			next.BaseUrl = *patch.BaseURL
		}
		if next.EmbeddingModel != nil {
			key, openErr := s.box.Open(existing.EncryptedKey, id)
			if patch.APIKey != nil {
				key = *patch.APIKey
			} else if openErr != nil {
				return ProviderView{}, errBad("无法读取模型凭据")
			}
			owner, err := s.queries.GetUserRoleAndStatus(ctx, existing.OwnerID)
			if err != nil {
				return ProviderView{}, err
			}
			if err := s.validateEmbedding(ctx, next.Api, next.BaseUrl, *next.EmbeddingModel, key, owner.Role == "admin"); err != nil {
				return ProviderView{}, err
			}
		}
	}
	var saved sqlcgen.Provider
	err = s.withTx(ctx, func(q *sqlcgen.Queries) error {
		live, lockErr := q.LockProviderByID(ctx, id)
		if lockErr != nil {
			if db.IsNotFound(lockErr) {
				return errNotFound("记录不存在")
			}
			return lockErr
		}
		if live.OwnerID != actor.ID && actor.Role != "admin" {
			return errForbidden("没有权限")
		}
		if patch.Shared != nil && *patch.Shared != live.Shared && actor.Role != "admin" {
			return errForbidden("没有权限")
		}

		if check && (live.Api != existing.Api || live.BaseUrl != existing.BaseUrl || live.EncryptedKey != existing.EncryptedKey || !sameModel(live.EmbeddingModel, existing.EmbeddingModel)) {
			return errConflict("检索配置已变化，请刷新后重试")
		}
		next := live
		if patch.Name != nil {
			next.Name = *patch.Name
		}
		if patch.API != nil {
			next.Api = *patch.API
		}
		if patch.BaseURL != nil {
			next.BaseUrl = *patch.BaseURL
		}
		if patch.Model != nil {
			next.Model = *patch.Model
		}
		if patch.Thinking != nil {
			next.Thinking = *patch.Thinking
		}
		if patch.HasEmbeddingModel {
			next.EmbeddingModel = patch.EmbeddingModel
		}
		if patch.Shared != nil {
			next.Shared = *patch.Shared
		}
		if patch.InputCost != nil {
			next.InputCost = *patch.InputCost
		}
		if patch.OutputCost != nil {
			next.OutputCost = *patch.OutputCost
		}
		if patch.APIKey != nil {
			sealed, sealErr := s.box.Seal(*patch.APIKey, live.ID)
			if sealErr != nil {
				return fmt.Errorf("seal provider api key: %w", sealErr)
			}
			next.EncryptedKey = sealed
		}

		if next.Thinking == ThinkingMax && !SupportsMaxThinking(next.Api, next.BaseUrl, next.Model) {
			return errBad(MaxThinkingUnavailableMsg)
		}

		updated, updErr := q.UpdateProvider(ctx, sqlcgen.UpdateProviderParams{
			ID:             next.ID,
			Name:           next.Name,
			Api:            next.Api,
			BaseUrl:        next.BaseUrl,
			Model:          next.Model,
			Thinking:       next.Thinking,
			EmbeddingModel: next.EmbeddingModel,
			EncryptedKey:   next.EncryptedKey,
			Shared:         next.Shared,
			InputCost:      next.InputCost,
			OutputCost:     next.OutputCost,
		})
		if updErr != nil {
			return updErr
		}
		saved = updated
		return nil
	})
	if err != nil {
		return ProviderView{}, err
	}
	views, err := s.enrichProviderViews(ctx, []sqlcgen.Provider{saved})
	if err != nil {
		return ProviderView{}, err
	}
	return views[0], nil
}

func (s *Service) withTx(ctx context.Context, fn func(q *sqlcgen.Queries) error) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(sqlcgen.New(tx)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func sameModel(a, b *string) bool { return a == b || a != nil && b != nil && *a == *b }

func (s *Service) validateEmbedding(ctx context.Context, api, base, model, key string, admin bool) error {
	if s.probeEmbedding == nil {
		return errBad("检索模型校验不可用")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := s.probeEmbedding(ctx, api, base, model, key, admin); err != nil {
		return errBad("检索模型校验失败：" + err.Error())
	}
	return nil
}
