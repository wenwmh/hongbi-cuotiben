package prompts

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts/sqlcgen"
)

const isoTimeMillis = "2006-01-02T15:04:05.000Z"

// StatusError carries an HTTP status code and user-facing Chinese error message.
type StatusError struct {
	Status  int
	Message string
}

func (e *StatusError) Error() string { return e.Message }

func errBad(msg string) error       { return &StatusError{Status: http.StatusBadRequest, Message: msg} }
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }

// Actor identifies the authenticated caller for prompt template operations.
type Actor struct {
	ID   string
	Role string
}

// CreateInput holds validated fields for creating a custom prompt template.
type CreateInput struct {
	Scope       string
	Name        string
	Description string
	Body        string
}

// PatchInput holds optional updates for a custom prompt template.
type PatchInput struct {
	Name        *string
	Description *string
	Body        *string
}

// PreviewInput holds validated fields for composing a prompt preview.
type PreviewInput struct {
	Scope        string
	TemplateID   string
	Body         string
	HasBody      bool
	Instructions string
}

// PreviewResult matches POST /api/prompt-templates/preview response.
type PreviewResult struct {
	ResolvedName string `json:"resolvedName"`
	Prompt       string `json:"prompt"`
}

// Service implements prompt template lifecycle and atomic cascade deletion.
type Service struct {
	pool    *pgxpool.Pool
	queries *sqlcgen.Queries
	nowFn   func() time.Time
}

// NewService constructs a Service backed by PostgreSQL pool.
func NewService(pool *pgxpool.Pool, nowFn func() time.Time) *Service {
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	return &Service{
		pool:    pool,
		queries: sqlcgen.New(pool),
		nowFn:   nowFn,
	}
}

func toTemplateView(row sqlcgen.PromptTemplate) TemplateView {
	ownerID := row.OwnerID
	return TemplateView{
		ID:          row.ID,
		OwnerID:     &ownerID,
		Scope:       row.Scope,
		Name:        row.Name,
		Description: row.Description,
		Body:        row.Body,
		Builtin:     false,
		CreatedAt:   row.CreatedAt.UTC().Format(isoTimeMillis),
		UpdatedAt:   row.UpdatedAt.UTC().Format(isoTimeMillis),
	}
}

// List returns built-in templates followed by the caller's custom templates sorted by updatedAt DESC, id ASC.
func (s *Service) List(ctx context.Context, actor Actor, scope string) ([]TemplateView, error) {
	if scope != "" && !ValidScope(scope) {
		return nil, errBad("数据校验失败")
	}
	builtins := BuiltinTemplates(scope)
	var rows []sqlcgen.PromptTemplate
	var err error
	if scope != "" {
		rows, err = s.queries.ListPromptTemplatesByOwnerAndScope(ctx, sqlcgen.ListPromptTemplatesByOwnerAndScopeParams{
			OwnerID: actor.ID,
			Scope:   scope,
		})
	} else {
		rows, err = s.queries.ListPromptTemplatesByOwner(ctx, actor.ID)
	}
	if err != nil {
		return nil, err
	}
	out := make([]TemplateView, 0, len(builtins)+len(rows))
	out = append(out, builtins...)
	for _, r := range rows {
		out = append(out, toTemplateView(r))
	}
	return out, nil
}

// Create inserts a new custom prompt template owned by actor.
func (s *Service) Create(ctx context.Context, actor Actor, in CreateInput) (TemplateView, error) {
	now := s.nowFn().UTC().Truncate(time.Millisecond)
	row, err := s.queries.CreatePromptTemplate(ctx, sqlcgen.CreatePromptTemplateParams{
		ID:          uuid.NewString(),
		OwnerID:     actor.ID,
		Scope:       in.Scope,
		Name:        in.Name,
		Description: in.Description,
		Body:        in.Body,
		CreatedAt:   now,
		UpdatedAt:   now,
	})
	if err != nil {
		return TemplateView{}, err
	}
	return toTemplateView(row), nil
}

// Update atomically updates a custom prompt template after row-locking it.
func (s *Service) Update(ctx context.Context, actor Actor, id string, patch PatchInput) (TemplateView, error) {
	if IsBuiltinID(id) {
		return TemplateView{}, errForbidden("系统内置预设模板不可直接编辑，请先克隆为自定义模板")
	}

	var saved sqlcgen.PromptTemplate
	err := s.withTx(ctx, func(q *sqlcgen.Queries) error {
		live, err := q.LockPromptTemplateByID(ctx, id)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if live.OwnerID != actor.ID && actor.Role != "admin" {
			return errForbidden("没有权限")
		}
		name := live.Name
		if patch.Name != nil {
			name = *patch.Name
		}
		desc := live.Description
		if patch.Description != nil {
			desc = *patch.Description
		}
		body := live.Body
		if patch.Body != nil {
			body = *patch.Body
		}
		updated, err := q.UpdatePromptTemplate(ctx, sqlcgen.UpdatePromptTemplateParams{
			ID:          live.ID,
			Name:        name,
			Description: desc,
			Body:        body,
			UpdatedAt:   s.nowFn().UTC().Truncate(time.Millisecond),
		})
		if err != nil {
			return err
		}
		saved = updated
		return nil
	})
	if err != nil {
		return TemplateView{}, err
	}
	return toTemplateView(saved), nil
}

// Clone duplicates a built-in template or the caller's own custom template.
func (s *Service) Clone(ctx context.Context, actor Actor, id string, customName *string) (TemplateView, error) {
	var srcScope, srcName, srcDesc, srcBody string
	if b, ok := GetBuiltinTemplate(id); ok {
		srcScope, srcName, srcDesc, srcBody = b.Scope, b.Name, b.Description, b.Body
	} else {
		row, err := s.queries.GetPromptTemplateByID(ctx, id)
		if err != nil {
			if db.IsNotFound(err) {
				return TemplateView{}, errNotFound("记录不存在")
			}
			return TemplateView{}, err
		}
		// Match apps/api/src/prompts.ts: custom templates can only be cloned by their owner.
		if row.OwnerID != actor.ID {
			return TemplateView{}, errForbidden("没有权限")
		}
		srcScope, srcName, srcDesc, srcBody = row.Scope, row.Name, row.Description, row.Body
	}

	clonedName := sliceUTF16(srcName, 195) + "（副本）"
	if customName != nil {
		clonedName = *customName
	}

	now := s.nowFn().UTC().Truncate(time.Millisecond)
	row, err := s.queries.CreatePromptTemplate(ctx, sqlcgen.CreatePromptTemplateParams{
		ID:          uuid.NewString(),
		OwnerID:     actor.ID,
		Scope:       srcScope,
		Name:        clonedName,
		Description: srcDesc,
		Body:        srcBody,
		CreatedAt:   now,
		UpdatedAt:   now,
	})
	if err != nil {
		return TemplateView{}, err
	}
	return toTemplateView(row), nil
}

// Preview composes the effective 3-layer prompt for the specified scope, template, draft body, and instructions.
func (s *Service) Preview(ctx context.Context, actor Actor, in PreviewInput) (PreviewResult, error) {
	var validated *TemplateView
	if in.TemplateID != "" {
		tpl, err := s.validateTemplateID(ctx, actor.ID, in.Scope, in.TemplateID)
		if err != nil {
			return PreviewResult{}, err
		}
		validated = &tpl
	}

	var resolvedName, templateBody string
	if in.HasBody && strings.TrimSpace(in.Body) != "" {
		if validated != nil {
			resolvedName = validated.Name
		} else {
			resolvedName = "自定义草稿"
		}
		templateBody = in.Body
	} else if validated != nil {
		resolvedName = validated.Name
		templateBody = validated.Body
	} else {
		def := DefaultTemplateForScope(in.Scope)
		resolvedName = def.Name
		templateBody = def.Body
	}

	var prompt string
	if in.Scope == ScopeGrade {
		prompt = ComposeGradingPrompt(templateBody, in.Instructions)
	} else {
		prompt = ComposeExtractPrompt(templateBody, in.Instructions)
	}
	return PreviewResult{
		ResolvedName: resolvedName,
		Prompt:       prompt,
	}, nil
}

func (s *Service) validateTemplateID(ctx context.Context, ownerID, expectedScope, templateID string) (TemplateView, error) {
	if b, ok := GetBuiltinTemplate(templateID); ok {
		if b.Scope != expectedScope {
			return TemplateView{}, errBad(fmt.Sprintf("所选模板适用于「%s」，与当前场景「%s」不匹配", scopeLabel(b.Scope), scopeLabel(expectedScope)))
		}
		return b, nil
	}
	row, err := s.queries.GetPromptTemplateByID(ctx, templateID)
	if err != nil {
		if db.IsNotFound(err) {
			return TemplateView{}, errBad("指定的 Prompt 模板不存在")
		}
		return TemplateView{}, err
	}
	if row.OwnerID != ownerID {
		return TemplateView{}, errForbidden("没有权限")
	}
	if row.Scope != expectedScope {
		return TemplateView{}, errBad(fmt.Sprintf("所选模板适用于「%s」，与当前场景「%s」不匹配", scopeLabel(row.Scope), scopeLabel(expectedScope)))
	}
	return toTemplateView(row), nil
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

// IsStatusError unwraps StatusError for HTTP error translation.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}
