package extract

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

const (
	// NotifyChannelPaperEvents is the dedicated PG LISTEN/NOTIFY channel for paper extraction SSE.
	NotifyChannelPaperEvents = "hongbi_paper_events"
)

// ErrModelNotConfigured indicates no accessible AI provider could be resolved for the user.
var ErrModelNotConfigured = errors.New("请先在模型设置中配置可用的 AI 引擎")

type userPrefs struct {
	ProviderID             *string `json:"providerId"`
	PaperProviderID        *string `json:"paperProviderId"`
	HelperProviderID       *string `json:"helperProviderId"`
	EmbeddingProviderID    *string `json:"embeddingProviderId"`
	RecheckProviderID      *string `json:"recheckProviderId"`
	EmbeddingMode          string  `json:"embeddingMode"`
	DefaultExtractPromptID *string `json:"defaultExtractPromptId"`
}

func parseUserPrefs(raw []byte) userPrefs {
	var p userPrefs
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	if strings.TrimSpace(p.EmbeddingMode) == "" {
		p.EmbeddingMode = "auto"
	}
	return p
}

// ResolveModelConfig resolves an accessible, decrypted ModelConfig matching runtime.ts modelFor().
func ResolveModelConfig(
	ctx context.Context,
	q *sqlcgen.Queries,
	box *crypto.SecretBox,
	ownerID string,
	explicitProviderID string,
	purpose string,
	fallbackShared bool,
) (*agent.ModelConfig, error) {
	if box == nil {
		return nil, errors.New("secret box not configured")
	}
	owner, err := q.GetUserByID(ctx, ownerID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, ErrModelNotConfigured
		}
		return nil, err
	}
	if owner.Disabled {
		return nil, ErrModelNotConfigured
	}
	prefs := parseUserPrefs(owner.Prefs)

	var candidates []string
	addCand := func(p *string) {
		if p != nil && strings.TrimSpace(*p) != "" {
			candidates = append(candidates, strings.TrimSpace(*p))
		}
	}
	if strings.TrimSpace(explicitProviderID) != "" {
		candidates = append(candidates, strings.TrimSpace(explicitProviderID))
	}
	switch purpose {
	case "paper":
		addCand(prefs.PaperProviderID)
		addCand(prefs.ProviderID)
	case "embedding":
		addCand(prefs.EmbeddingProviderID)
		addCand(prefs.ProviderID)
	case "helper":
		addCand(prefs.HelperProviderID)
		addCand(prefs.ProviderID)
	case "recheck":
		addCand(prefs.RecheckProviderID)
		addCand(prefs.ProviderID)
	default:
		addCand(prefs.ProviderID)
	}

	seen := make(map[string]struct{}, len(candidates))
	for _, pid := range candidates {
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}
		cfg, ok := loadAccessibleProvider(ctx, q, box, ownerID, pid)
		if !ok {
			continue
		}
		if purpose == "embedding" && cfg.EmbeddingModel == "" {
			continue
		}
		return cfg, nil
	}

	if !fallbackShared {
		return nil, ErrModelNotConfigured
	}
	sharedRows, err := q.ListSharedProviders(ctx)
	if err != nil {
		return nil, err
	}
	// If purpose is embedding, only return shared providers that explicitly configure embedding_model.
	if purpose == "embedding" {
		for _, r := range sharedRows {
			if r.EmbeddingModel == nil || strings.TrimSpace(*r.EmbeddingModel) == "" {
				continue
			}
			if cfg, ok := decryptSharedRow(r, box); ok {
				return cfg, nil
			}
		}
		return nil, ErrModelNotConfigured
	}
	for _, r := range sharedRows {
		if cfg, ok := decryptSharedRow(r, box); ok {
			return cfg, nil
		}
	}
	return nil, ErrModelNotConfigured
}

func loadAccessibleProvider(ctx context.Context, q *sqlcgen.Queries, box *crypto.SecretBox, ownerID, pid string) (*agent.ModelConfig, bool) {
	p, err := q.GetProviderByID(ctx, pid)
	if err != nil {
		return nil, false
	}
	if p.OwnerID != ownerID && !p.Shared {
		return nil, false
	}
	creator, err := q.GetUserByID(ctx, p.OwnerID)
	if err != nil || creator.Disabled {
		return nil, false
	}
	key, err := box.Open(p.EncryptedKey, p.ID)
	if err != nil {
		return nil, false
	}
	embModel := ""
	if p.EmbeddingModel != nil {
		embModel = strings.TrimSpace(*p.EmbeddingModel)
	}
	return &agent.ModelConfig{
		ProviderID:     p.ID,
		Model:          p.Model,
		API:            p.Api,
		BaseURL:        p.BaseUrl,
		APIKey:         key,
		Admin:          creator.Role == "admin",
		InputCost:      p.InputCost,
		OutputCost:     p.OutputCost,
		EmbeddingModel: embModel,
		Thinking:       p.Thinking,
	}, true
}

func decryptSharedRow(r sqlcgen.ListSharedProvidersRow, box *crypto.SecretBox) (*agent.ModelConfig, bool) {
	key, err := box.Open(r.EncryptedKey, r.ID)
	if err != nil {
		return nil, false
	}
	embModel := ""
	if r.EmbeddingModel != nil {
		embModel = strings.TrimSpace(*r.EmbeddingModel)
	}
	return &agent.ModelConfig{
		ProviderID:     r.ID,
		Model:          r.Model,
		API:            r.Api,
		BaseURL:        r.BaseUrl,
		APIKey:         key,
		Admin:          r.CreatorRole == "admin",
		InputCost:      r.InputCost,
		OutputCost:     r.OutputCost,
		EmbeddingModel: embModel,
		Thinking:       r.Thinking,
	}, true
}

// ResolveDefaultExtractPromptID returns the user's configured defaultExtractPromptId when valid.
func ResolveDefaultExtractPromptID(ctx context.Context, q *sqlcgen.Queries, ownerID string) *string {
	owner, err := q.GetUserByID(ctx, ownerID)
	if err != nil {
		return nil
	}
	prefs := parseUserPrefs(owner.Prefs)
	if prefs.DefaultExtractPromptID == nil {
		return nil
	}
	tid := strings.TrimSpace(*prefs.DefaultExtractPromptID)
	if tid == "" {
		return nil
	}
	if b, ok := prompts.GetBuiltinTemplate(tid); ok && b.Scope == prompts.ScopeExtractPaper {
		return &tid
	}
	if row, err := q.GetPromptTemplateByID(ctx, tid); err == nil && row.OwnerID == ownerID && row.Scope == prompts.ScopeExtractPaper {
		return &tid
	}
	return nil
}

// ResolveExtractPromptBody resolves a builtin or user-owned extract_paper prompt template body.
func ResolveExtractPromptBody(ctx context.Context, q *sqlcgen.Queries, ownerID string, templateID *string) string {
	if templateID != nil && strings.TrimSpace(*templateID) != "" {
		tid := strings.TrimSpace(*templateID)
		if b, ok := prompts.GetBuiltinTemplate(tid); ok && b.Scope == prompts.ScopeExtractPaper {
			return b.Body
		}
		if row, err := q.GetPromptTemplateByID(ctx, tid); err == nil && row.OwnerID == ownerID && row.Scope == prompts.ScopeExtractPaper {
			return row.Body
		}
	}
	return prompts.DefaultTemplateForScope(prompts.ScopeExtractPaper).Body
}

// PaperEventPayload aligns with both apps/worker ProgressEvent and SSE consumers on hongbi_paper_events.
type PaperEventPayload struct {
	Type          string  `json:"type"`
	ID            string  `json:"id"`
	PaperID       string  `json:"paperId"`
	Status        string  `json:"status"`
	ProgressText  string  `json:"progressText"`
	Progress      int     `json:"progress"`
	Stage         string  `json:"stage,omitempty"`
	Message       string  `json:"message,omitempty"`
	Error         *string `json:"error,omitempty"`
	PageCount     int32   `json:"pageCount,omitempty"`
	QuestionCount int     `json:"questionCount,omitempty"`
	UpdatedAt     string  `json:"updatedAt"`
}

// PublishPaperEvent emits a PostgreSQL NOTIFY on both hongbi_paper_events and hongbi_progress.
func PublishPaperEvent(ctx context.Context, exec queue.NotifyExec, ev PaperEventPayload) error {
	if exec == nil {
		return nil
	}
	if ev.Type == "" {
		ev.Type = "paper"
	}
	if ev.ID == "" {
		ev.ID = ev.PaperID
	}
	if ev.Message == "" {
		ev.Message = ev.ProgressText
	}
	if ev.UpdatedAt == "" {
		ev.UpdatedAt = time.Now().UTC().Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
	}
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	payload := string(raw)
	if err := queue.PublishNotify(ctx, exec, NotifyChannelPaperEvents, payload); err != nil {
		return err
	}
	return queue.PublishNotify(ctx, exec, queue.NotifyChannelProgress, payload)
}
