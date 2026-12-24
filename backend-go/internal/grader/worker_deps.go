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
	SolveHeartbeatInterval time.Duration
}

// BatchEventPayload matches the locked PG LISTEN/NOTIFY wire contract on hongbi_batch_events (<= 7500B).
type BatchEventPayload struct {
	Type         string `json:"type"` // "submission" | "result" | "batch_draft"
	BatchID      string `json:"batchId"`
	SubmissionID string `json:"submissionId,omitempty"`
	ResultID     string `json:"resultId,omitempty"`
	Status       string `json:"status"`
	ProgressText string `json:"progressText,omitempty"`
	PageCount    int32  `json:"pageCount,omitempty"`
}

// PublishBatchEvent emits a lightweight JSON notification (strictly <= 7500B) on hongbi_batch_events.
func PublishBatchEvent(ctx context.Context, exec queue.NotifyExec, ev BatchEventPayload) error {
	if exec == nil {
		return nil
	}
	ev.ProgressText = TruncateRunes(SanitizeDiagnosticText(ev.ProgressText), 400)
	raw, err := MarshalJSONNoEscape(ev)
	if err != nil {
		return err
	}
	if len(raw) > MaxBatchNotifyBytes {
		ev.ProgressText = TruncateRunes(ev.ProgressText, 80)
		raw, err = MarshalJSONNoEscape(ev)
		if err != nil {
			return err
		}
		if len(raw) > MaxBatchNotifyBytes {
			ev.ProgressText = ""
			raw, _ = MarshalJSONNoEscape(ev)
		}
	}
	return queue.PublishNotify(ctx, exec, queue.NotifyChannelBatchEvents, string(raw))
}

type userPrefs struct {
	ProviderID          *string `json:"providerId"`
	PaperProviderID     *string `json:"paperProviderId"`
	HelperProviderID    *string `json:"helperProviderId"`
	EmbeddingProviderID *string `json:"embeddingProviderId"`
	RecheckProviderID   *string `json:"recheckProviderId"`
	EmbeddingMode       string  `json:"embeddingMode"`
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
	case "embedding":
		if exp != "" {
			cands = append(cands, exp)
		}
		add(prefs.EmbeddingProviderID)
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
		if purpose == "embedding" && emb == "" {
			continue
		}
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
		if purpose == "embedding" && emb == "" {
			continue
		}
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
	return fmt.Sprintf("submissions/%s/pages/page-%d-%s.jpg", pageSetID, page, res)
}

func RemoveSubmissionPages(ctx context.Context, store storage.Store, subID string, pageSetID *string, pageCount int32) {
	if store == nil || pageCount <= 0 {
		return
	}
	setID := subID
	if pageSetID != nil && *pageSetID != "" {
		setID = *pageSetID
	}
	for p := 1; p <= int(pageCount); p++ {
		_ = store.Delete(ctx, SubmissionPageKey(setID, p, "full"))
		_ = store.Delete(ctx, SubmissionPageKey(setID, p, "preview"))
	}
}

func ReadSubmissionPageBytes(ctx context.Context, store storage.Store, subID string, pageSetID *string, page int, preferRes string) ([]byte, error) {
	setID := subID
	if pageSetID != nil && *pageSetID != "" {
		setID = *pageSetID
	}
	if preferRes == "full" {
		if b, err := store.Get(ctx, SubmissionPageKey(setID, page, "full"), maxRenderedSubPageBytes); err == nil && len(b) > 0 {
			return b, nil
		}
	}
	b, err := store.Get(ctx, SubmissionPageKey(setID, page, "preview"), maxRenderedSubPageBytes)
	if err != nil || len(b) == 0 {
		return nil, fmt.Errorf("原卷第 %d 页图片不存在", page)
	}
	return b, nil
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
