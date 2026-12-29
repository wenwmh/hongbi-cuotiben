package grader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	MaxBatchNotifyBytes       = 7500
	ReferenceFullMaxPages     = 4
	ReferenceFullMaxBytes     = 16_000_000
	RegradeWindowFullBudget   = 16_000_000
	RegradeWindowHardMaxBytes = 20_000_000
	RegradeTotalFullBudget    = 48_000_000
	maxRenderedSubPageBytes   = 16 * 1024 * 1024
)

// ErrModelNotConfigured maps to HTTP 409 matching apps/worker/src/workflow.ts ModelConfigurationError.
var ErrModelNotConfigured = errors.New("请先选择可用的模型接口")

// WorkerDeps bundles shared dependencies for all M3-A River workers.
type WorkerDeps struct {
	Pool                   *pgxpool.Pool
	Box                    *crypto.SecretBox
	Store                  storage.Store
	PyTools                *pytools.Client
	Engine                 *agent.ReActEngine
	RiverClient            *river.Client[pgx.Tx]
	NotifyBus              *queue.NotifyBus
	WorkDir                string
	Logger                 *slog.Logger
	RecordAuxUsage         func(ownerID string, meta agent.AIMeta)
	AskOverride            AskFunc
	RecheckAskOverride     AskFunc
	SolveLeaseDuration     time.Duration
	SolveWaitTimeout       time.Duration
	AnchorYieldTimeout     time.Duration
	SolveHeartbeatInterval time.Duration
	AutoSortPages          bool
	AutoSortTimeout        time.Duration
}

type userPrefs struct {
	ProviderID       *string `json:"providerId"`
	PaperProviderID  *string `json:"paperProviderId"`
	HelperProviderID *string `json:"helperProviderId"`

	RecheckProviderID *string `json:"recheckProviderId"`
}

func parseUserPrefs(raw []byte) userPrefs {
	var p userPrefs
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	return p
}

// ResolveModelConfig mirrors apps/worker/src/runtime.ts modelFor() with exact purpose precedence
// (notably recheckProviderId precedes explicitProviderId for purpose="recheck").
func ResolveModelConfig(
	ctx context.Context,
	q *sqlcgen.Queries,
	box *crypto.SecretBox,
	ownerID string,
	explicitProviderID string,
	purpose string,
	fallbackShared bool,
) (*agent.ModelConfig, error) {
	// Embedding callers must use agent.ResolveModelPolicy, never a chat fallback.
	if purpose == "embedding" {
		return nil, agent.ErrEmbeddingConfig
	}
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
	var cands []string
	add := func(p *string) {
		if p != nil && strings.TrimSpace(*p) != "" {
			cands = append(cands, strings.TrimSpace(*p))
		}
	}
	exp := strings.TrimSpace(explicitProviderID)
	switch purpose {
	case "recheck":
		add(prefs.RecheckProviderID)
		if exp != "" {
			cands = append(cands, exp)
		}
		add(prefs.ProviderID)
	case "paper":
		if exp != "" {
			cands = append(cands, exp)
		}
		add(prefs.PaperProviderID)
		add(prefs.ProviderID)
	case "helper":
		if exp != "" {
			cands = append(cands, exp)
		}
		add(prefs.HelperProviderID)
		add(prefs.ProviderID)
	default:
		if exp != "" {
			cands = append(cands, exp)
		}
		add(prefs.ProviderID)
	}
	seen := make(map[string]bool, len(cands))
	for _, pid := range cands {
		if seen[pid] {
			continue
		}
		seen[pid] = true
		p, err := q.GetProviderByID(ctx, pid)
		if err != nil || (p.OwnerID != ownerID && !p.Shared) {
			continue
		}
		creator, err := q.GetUserByID(ctx, p.OwnerID)
		if err != nil || creator.Disabled {
			continue
		}
		key, err := box.Open(p.EncryptedKey, p.ID)
		if err != nil {
			continue
		}
		emb := strings.TrimSpace(derefStr(p.EmbeddingModel))
		return &agent.ModelConfig{
			ProviderID: p.ID, Model: p.Model, API: p.Api, BaseURL: p.BaseUrl, APIKey: key,
			Admin: creator.Role == "admin", InputCost: p.InputCost, OutputCost: p.OutputCost,
			EmbeddingModel: emb, Thinking: p.Thinking,
		}, nil
	}
	if !fallbackShared {
		return nil, ErrModelNotConfigured
	}
	shared, err := q.ListSharedProviders(ctx)
	if err != nil {
		return nil, err
	}
	for _, r := range shared {
		emb := strings.TrimSpace(derefStr(r.EmbeddingModel))
		key, err := box.Open(r.EncryptedKey, r.ID)
		if err != nil {
			continue
		}
		return &agent.ModelConfig{
			ProviderID: r.ID, Model: r.Model, API: r.Api, BaseURL: r.BaseUrl, APIKey: key,
			Admin: r.CreatorRole == "admin", InputCost: r.InputCost, OutputCost: r.OutputCost,
			EmbeddingModel: emb, Thinking: r.Thinking,
		}, nil
	}
	return nil, ErrModelNotConfigured
}

func ResolveGradePromptBody(ctx context.Context, q *sqlcgen.Queries, ownerID string, templateID *string) string {
	if templateID != nil && strings.TrimSpace(*templateID) != "" {
		tid := strings.TrimSpace(*templateID)
		if b, ok := prompts.GetBuiltinTemplate(tid); ok && b.Scope == prompts.ScopeGrade {
			return b.Body
		}
		if row, err := q.GetPromptTemplateByID(ctx, tid); err == nil && row.OwnerID == ownerID && row.Scope == prompts.ScopeGrade {
			return row.Body
		}
	}
	return prompts.DefaultTemplateForScope(prompts.ScopeGrade).Body
}

func SubmissionPageKey(pageSetID string, page int, res string) string {
	return assets.PageKey("submission", pageSetID, page, res)
}

func submissionSetID(subID string, pageSetID *string) string {
	if pageSetID != nil && *pageSetID != "" {
		return *pageSetID
	}
	return subID
}

// Only remove files from the superseded set. Keep its spatial provenance.
func (deps *WorkerDeps) RemoveSubmissionPages(ctx context.Context, subID string, pageSetID *string, pageCount int32) {
	if deps.Store == nil || pageCount <= 0 {
		return
	}
	setID := submissionSetID(subID, pageSetID)
	keys := assets.SubmissionPageKeys(setID, int(pageCount))
	rows, err := sqlcgen.New(deps.Pool).ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: subID, PageSetID: setID,
	})
	if err != nil && deps.Logger != nil {
		deps.Logger.Warn("list superseded pages", "submission", subID, "err", err)
	}
	for _, row := range rows {
		keys = append(keys, row.FullImageKey, row.PreviewImageKey)
	}
	if err := assets.DeletePageObjects(ctx, deps.Store, keys); err != nil && deps.Logger != nil {
		deps.Logger.Warn("delete superseded pages", "submission", subID, "err", err)
	}
}

func (deps *WorkerDeps) ReadSubmissionPageBytes(ctx context.Context, subID string, pageSetID *string, page int, preferRes string) (string, []byte, error) {
	p, err := assets.LookupPage(ctx, deps.Pool, "submission", subID, submissionSetID(subID, pageSetID), page)
	if err != nil {
		return "", nil, err
	}
	key, data, err := p.Read(ctx, deps.Store, preferRes, maxRenderedSubPageBytes)
	if errors.Is(err, storage.ErrNotFound) {
		return "", nil, fmt.Errorf("原卷第 %d 页图片不存在", page)
	}
	return key, data, err
}

func RenderSourcesToSubmissionStore(
	ctx context.Context,
	py *pytools.Client,
	store storage.Store,
	workDir string,
	pageSetID string,
	sourceFilesJSON []byte,
	logger *slog.Logger,
) ([]RenderedPageMeta, []string, error) {
	var sources []figures.SourceFile
	if len(sourceFilesJSON) > 0 {
		_ = json.Unmarshal(sourceFilesJSON, &sources)
	}
	if len(sources) == 0 {
		return nil, nil, errors.New("答卷缺少有效原卷文件")
	}
	var all []RenderedPageMeta
	var written []string
	pageIdx := int32(0)
	for fileIdx, src := range sources {
		outDirRel := filepath.ToSlash(filepath.Join("render", pageSetID, uuid.NewString()))
		resp, err := py.PDFRenderToDir(ctx, pytools.PDFRenderToDirRequest{
			SourceKey: src.Key, OutputDir: outDirRel, Mime: src.Mime,
		})
		if err != nil {
			assets.RemoveWorkPath(workDir, outDirRel, true, logger)
			return nil, written, err
		}
		for _, pm := range resp.Pages {
			pageIdx++
			if pageIdx > 200 {
				assets.RemoveWorkPath(workDir, outDirRel, true, logger)
				return nil, written, errors.New("原卷超出渲染预算")
			}
			fullBytes, err := assets.ReadWorkFileLimited(workDir, outDirRel, pm.FullRelPath, false, maxRenderedSubPageBytes)
			if err != nil {
				assets.RemoveWorkPath(workDir, outDirRel, true, logger)
				return nil, written, err
			}
			prevBytes, err := assets.ReadWorkFileLimited(workDir, outDirRel, pm.PreviewRelPath, false, maxRenderedSubPageBytes)
			if err != nil || len(prevBytes) == 0 {
				prevBytes = fullBytes
			}
			fullKey := SubmissionPageKey(pageSetID, int(pageIdx), "full")
			prevKey := SubmissionPageKey(pageSetID, int(pageIdx), "preview")
			if err := store.Put(ctx, fullKey, fullBytes); err != nil {
				assets.RemoveWorkPath(workDir, outDirRel, true, logger)
				return nil, written, err
			}
			written = append(written, fullKey)
			if err := store.Put(ctx, prevKey, prevBytes); err != nil {
				assets.RemoveWorkPath(workDir, outDirRel, true, logger)
				return nil, written, err
			}
			written = append(written, prevKey)
			matRaw, _ := json.Marshal(pm.PDFMatrix)
			rot := int16(0)
			if r := ((pm.RotationDeg % 360) + 360) % 360; r == 90 || r == 180 || r == 270 {
				rot = int16(r)
			}
			all = append(all, RenderedPageMeta{
				PageIndex: pageIdx, SourceFileIndex: int32(fileIdx), SourcePageNo: max(int32(1), int32(pm.Page)),
				WidthPx: max(int32(1), int32(pm.WidthPx)), HeightPx: max(int32(1), int32(pm.HeightPx)),
				RotationDeg: rot, PDFMatrix: matRaw, FullImageKey: fullKey, PreviewImageKey: prevKey,
				Base64Full: base64.StdEncoding.EncodeToString(fullBytes), Base64Preview: base64.StdEncoding.EncodeToString(prevBytes),
			})
		}
		assets.RemoveWorkPath(workDir, outDirRel, true, logger)
	}
	return all, written, nil
}

func IsAutoDraftPaper(sourceKind string, sourceFilesJSON []byte) bool {
	if sourceKind != "draft" {
		return false
	}
	var sf []json.RawMessage
	_ = json.Unmarshal(sourceFilesJSON, &sf)
	return len(sf) == 0
}

func ParseDraftStandard(raw []byte) *DraftStandard {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var ds DraftStandard
	if err := json.Unmarshal(raw, &ds); err != nil || ds.Status == "" {
		return nil
	}
	if ds.Questions == nil {
		ds.Questions = []DraftStandardQuestion{}
	}
	return &ds
}
