package grader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

const (
	defaultAutoSortTimeout = 30 * time.Second
	maxAutoSortPages       = 12
)

type autoSortSourceAsset struct {
	Name           string `json:"name"`
	Mime           string `json:"mime"`
	OrderConfirmed bool   `json:"orderConfirmed"`
}

func (w *GradeSubmissionWorker) maybeAutoSortRenderedPages(
	ctx context.Context,
	claimed *sqlcgen.UpdateSubmissionClaimRow,
	batch sqlcgen.Batch,
	pageSetID string,
	rendered []RenderedPageMeta,
) ([]RenderedPageMeta, error) {
	deps := w.Deps
	if deps == nil || !autoSortEnabled(deps) || len(rendered) < 1 || len(rendered) > maxAutoSortPages {
		return rendered, nil
	}
	var sources []autoSortSourceAsset
	if err := json.Unmarshal(claimed.SourceFiles, &sources); err != nil ||
		len(sources) != len(rendered) || !autoSortEligibleSources(sources) {
		return rendered, nil
	}
	if deps.Engine == nil && deps.AskOverride == nil {
		return rendered, nil
	}

	q := sqlcgen.New(deps.Pool)
	modelCfg, err := ResolveModelConfig(
		ctx, q, deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "helper", true,
	)
	if err != nil {
		w.logAutoSortFailure(batch.ID, "resolve model", err)
		return rendered, nil
	}
	items := make([]sortablePageItem, 0, len(rendered))
	for i, page := range rendered {
		raw := page.Base64Preview
		if raw == "" {
			raw = page.Base64Full
		}
		decoded, decodeErr := decodeBase64Strict(raw)
		if decodeErr != nil {
			w.logAutoSortFailure(batch.ID, "decode render", decodeErr)
			return rendered, nil
		}
		normalized, normErr := normalizeVisionImageJPEG(decoded, 768, 75)
		if normErr != nil {
			w.logAutoSortFailure(batch.ID, "normalize render", normErr)
			return rendered, nil
		}
		items = append(items, sortablePageItem{Index: i, Name: sources[i].Name, Data: normalized})
	}

	timeout := autoSortTimeout(deps)
	sortCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	onMeta := func(meta agent.AIMeta) {
		if meta.CallID == "" {
			meta.CallID = uuid.NewString()
		}
		PersistAuxUsageEvent(ctx, deps.Pool, batch.OwnerID, "helper", meta)
		if deps.RecordAuxUsage != nil {
			deps.RecordAuxUsage(batch.OwnerID, meta)
		}
	}
	parsed, err := askSortPagesModel(sortCtx, deps.Engine, deps.AskOverride, *modelCfg, items, onMeta)
	if err != nil {
		w.logAutoSortFailure(batch.ID, "model", err)
		return rendered, nil
	}
	response := finalizeSortPagesResponse(items, parsed)
	if !validSortOrder(response.Order, len(rendered)) {
		w.logAutoSortFailure(batch.ID, "validate order", errors.New("返回页序不是完整排列"))
		return rendered, nil
	}
	rotationByIndex := make(map[int]int, len(response.Pages))
	hasRotation := false
	for _, p := range response.Pages {
		if rot := normalizeQuarterTurnDeg(p.RotationDeg); rot != 0 {
			rotationByIndex[p.Index] = rot
			hasRotation = true
		}
	}
	if samePageOrder(response.Order) && !hasRotation {
		return rendered, nil
	}
	reordered, err := rewriteSortedAndRotatedRenderedPages(ctx, deps.Store, pageSetID, rendered, response.Order, rotationByIndex)
	if err != nil {
		return nil, err
	}
	return reordered, nil
}

func autoSortEligibleSources(sources []autoSortSourceAsset) bool {
	for _, source := range sources {
		if source.OrderConfirmed || !strings.HasPrefix(source.Mime, "image/") {
			return false
		}
	}
	return true
}

func validSortOrder(order []int, n int) bool {
	if len(order) != n {
		return false
	}
	seen := make([]bool, n)
	for _, index := range order {
		if index < 0 || index >= n || seen[index] {
			return false
		}
		seen[index] = true
	}
	return true
}

func samePageOrder(order []int) bool {
	for i, index := range order {
		if i != index {
			return false
		}
	}
	return true
}

func autoSortEnabled(deps *WorkerDeps) bool {
	if deps.AutoSortPages {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("GRADE_AUTO_SORT_PAGES"))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func autoSortTimeout(deps *WorkerDeps) time.Duration {
	if deps.AutoSortTimeout > 0 {
		return deps.AutoSortTimeout
	}
	raw := strings.TrimSpace(os.Getenv("GRADE_AUTO_SORT_TIMEOUT_MS"))
	if raw == "" {
		return defaultAutoSortTimeout
	}
	ms, err := strconv.Atoi(raw)
	if err != nil {
		return defaultAutoSortTimeout
	}
	if ms < 5000 {
		ms = 5000
	}
	if ms > 90000 {
		ms = 90000
	}
	return time.Duration(ms) * time.Millisecond
}

type sortedRenderedPayload struct {
	page    RenderedPageMeta
	full    []byte
	preview []byte
}

func rewriteSortedRenderedPages(
	ctx context.Context,
	store interface {
		Put(context.Context, string, []byte) error
	},
	pageSetID string,
	rendered []RenderedPageMeta,
	order []int,
) ([]RenderedPageMeta, error) {
	return rewriteSortedAndRotatedRenderedPages(ctx, store, pageSetID, rendered, order, nil)
}

func rewriteSortedAndRotatedRenderedPages(
	ctx context.Context,
	store interface {
		Put(context.Context, string, []byte) error
	},
	pageSetID string,
	rendered []RenderedPageMeta,
	order []int,
	rotationByIndex map[int]int,
) ([]RenderedPageMeta, error) {
	payloads := make([]sortedRenderedPayload, len(order))
	for newPosition, oldIndex := range order {
		page := rendered[oldIndex]
		full, err := base64.StdEncoding.DecodeString(page.Base64Full)
		if err != nil || len(full) == 0 {
			return nil, fmt.Errorf("排页后第 %d 页原图解码失败", oldIndex+1)
		}
		preview := full
		hasDistinctPreview := false
		if page.Base64Preview != "" && page.Base64Preview != page.Base64Full {
			if prev, perr := base64.StdEncoding.DecodeString(page.Base64Preview); perr == nil && len(prev) > 0 {
				preview = prev
				hasDistinctPreview = true
			}
		}
		if rot := normalizeQuarterTurnDeg(rotationByIndex[oldIndex]); rot != 0 {
			rotFull, newW, newH, rerr := rotateRasterImageBytesJPEG(full, rot, 92)
			if rerr != nil {
				return nil, fmt.Errorf("排页旋正第 %d 页原图失败: %w", oldIndex+1, rerr)
			}
			full = rotFull
			page.Base64Full = base64.StdEncoding.EncodeToString(rotFull)
			page.WidthPx = max(int32(1), int32(newW))
			page.HeightPx = max(int32(1), int32(newH))
			page.RotationDeg = 0
			if hasDistinctPreview {
				rotPrev, _, _, perr := rotateRasterImageBytesJPEG(preview, rot, 85)
				if perr != nil {
					preview = rotFull
					page.Base64Preview = page.Base64Full
				} else {
					preview = rotPrev
					page.Base64Preview = base64.StdEncoding.EncodeToString(rotPrev)
				}
			} else {
				preview = rotFull
				page.Base64Preview = page.Base64Full
			}
		}
		payloads[newPosition] = sortedRenderedPayload{page: page, full: full, preview: preview}
	}
	out := make([]RenderedPageMeta, len(order))
	for newPosition, payload := range payloads {
		pageIndex := int32(newPosition + 1)
		fullKey := SubmissionPageKey(pageSetID, int(pageIndex), "full")
		previewKey := SubmissionPageKey(pageSetID, int(pageIndex), "preview")
		if err := store.Put(ctx, fullKey, payload.full); err != nil {
			return nil, err
		}
		if err := store.Put(ctx, previewKey, payload.preview); err != nil {
			return nil, err
		}
		page := payload.page
		page.PageIndex = pageIndex
		page.FullImageKey = fullKey
		page.PreviewImageKey = previewKey
		out[newPosition] = page
	}
	return out, nil
}

func (w *GradeSubmissionWorker) logAutoSortFailure(batchID, stage string, err error) {
	if w.Deps.Logger == nil {
		return
	}
	w.Deps.Logger.Warn("auto sort pages skipped",
		"batch_id", batchID, "stage", stage, "error", err)
}
