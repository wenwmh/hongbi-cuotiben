package grader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// SolveAnchorWorker processes "solve_anchor" River jobs on QueueAnchor (concurrency=2).
type SolveAnchorWorker struct {
	river.WorkerDefaults[queue.SolveAnchorArgs]
	Deps *WorkerDeps
}

func (w *SolveAnchorWorker) Work(ctx context.Context, job *river.Job[queue.SolveAnchorArgs]) error {
	if w.Deps == nil || w.Deps.Pool == nil {
		return errors.New("solve_anchor worker dependencies not configured")
	}
	if err := w.RunAnchor(ctx, job.Args); err != nil {
		if isTerminalHandled(err) {
			return river.JobCancel(err)
		}
		return err
	}
	return nil
}

func (w *SolveAnchorWorker) RunAnchor(ctx context.Context, args queue.SolveAnchorArgs) error {
	q := sqlcgen.New(w.Deps.Pool)
	batch, err := q.GetBatchByID(ctx, args.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	if formalPaperSupersedesSolveAnchor(ctx, q, batch.PaperID) {
		return nil
	}
	ds := ParseDraftStandard(batch.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) == "" || derefStr(ds.SolvingToken) != args.Token {
		return nil
	}
	sub, err := q.GetSubmissionByID(ctx, args.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			_ = FailSolveAnchorTx(ctx, w.Deps.Pool, batch.ID, args.Token, "源答卷不存在，无法生成草稿标准")
			return nil
		}
		return err
	}
	if sub.BatchID != batch.ID {
		_ = FailSolveAnchorTx(ctx, w.Deps.Pool, batch.ID, args.Token, "源答卷不存在，无法生成草稿标准")
		return nil
	}
	_, err = ExecuteSolveAnchor(ctx, w.Deps, batch, sub, args.Token, nil, nil)
	return err
}

func hasFormalPaperRead(ctx context.Context, q *sqlcgen.Queries, paperID *string) bool {
	if paperID == nil || *paperID == "" {
		return false
	}
	p, err := q.GetPaperByID(ctx, *paperID)
	if err != nil {
		return false
	}
	return !IsAutoDraftPaper(p.SourceKind, p.SourceFiles)
}

func needsSolveBeforeGradeLive(ctx context.Context, q *sqlcgen.Queries, batch sqlcgen.Batch) bool {
	if !batch.SolveBeforeGrade || strings.TrimSpace(batch.ReferenceText) != "" {
		return false
	}
	var refs []json.RawMessage
	_ = json.Unmarshal(batch.ReferenceFiles, &refs)
	if len(refs) > 0 {
		return false
	}
	if !hasFormalPaperRead(ctx, q, batch.PaperID) {
		return true
	}
	return batch.PaperID != nil && formalPaperHasMissingTruthSlots(ctx, q, *batch.PaperID)
}

// ExecuteSolveAnchor runs Solve-Before-Grade with a 30s lease heartbeat and 128MB page budget.
func ExecuteSolveAnchor(
	ctx context.Context,
	deps *WorkerDeps,
	batch sqlcgen.Batch,
	sub sqlcgen.Submission,
	token string,
	preRendered []agent.PageImage,
	progressSink func(text string),
) (string, error) {
	q := sqlcgen.New(deps.Pool)
	if formalPaperSupersedesSolveAnchor(ctx, q, batch.PaperID) {
		return "superseded", nil
	}

	solveCtx, cancelSolve := context.WithCancel(ctx)
	defer cancelSolve()
	var leaseLost atomic.Bool

	hbInterval := deps.SolveHeartbeatInterval
	if hbInterval <= 0 {
		hbInterval = SolveHeartbeatInterval
	}
	hbStop := make(chan struct{})
	var hbWG sync.WaitGroup
	var stopOnce sync.Once
	stopHeartbeat := func() {
		stopOnce.Do(func() {
			close(hbStop)
			hbWG.Wait()
		})
	}
	hbWG.Add(1)
	go func() {
		defer hbWG.Done()
		t := time.NewTicker(hbInterval)
		defer t.Stop()
		for {
			select {
			case <-hbStop:
				return
			case <-solveCtx.Done():
				return
			case <-t.C:
				if !renewSolveLease(solveCtx, deps.Pool, batch.ID, token) {
					leaseLost.Store(true)
					cancelSolve()
					return
				}
			}
		}
	}()
	defer stopHeartbeat()

	pages, pageKeys, tempWritten, err := loadSolveAnchorPages(solveCtx, deps, batch, sub, preRendered)
	defer func() {
		if len(tempWritten) > 0 && deps.Store != nil {
			cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			for _, k := range tempWritten {
				_ = deps.Store.Delete(cCtx, k)
			}
		}
	}()
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(ctx, &leaseLost, deps.Pool, batch.ID, token, err, deps.RiverClient != nil)
	}
	if leaseLost.Load() {
		return "superseded", nil
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}

	modelCfg, err := ResolveModelConfig(solveCtx, q, deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "grade", true)
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(ctx, &leaseLost, deps.Pool, batch.ID, token, err, deps.RiverClient != nil)
	}
	promptBody := ResolveGradePromptBody(solveCtx, q, batch.OwnerID, batch.PromptTemplateID)
	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: deps.PyTools, WorkDir: deps.WorkDir, PageSourceKeys: pageKeys, Logger: deps.Logger,
		TenantID: batch.OwnerID, JobID: batch.ID,
	})

	usage := make(gradeUsage)
	recordAnchorMeta := func(m *AIMeta) {
		if m == nil {
			return
		}
		usage.add("helper", m)
		if deps.RecordAuxUsage != nil {
			var cost float64
			if m.CostUsd != nil {
				cost = *m.CostUsd
			}
			var cached int64
			if m.CachedInputTokens != nil {
				cached = *m.CachedInputTokens
			}
			deps.RecordAuxUsage(batch.OwnerID, agent.AIMeta{
				CachedInputTokens: cached,
				CallID:            m.CallID, Model: m.Model, DurationMs: m.DurationMs,
				InputTokens: m.InputTokens, OutputTokens: m.OutputTokens, CostUsd: cost,
			})
		}
	}
	persistAnchorUsage := func() {
		if len(usage) == 0 {
			return
		}
		uCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = usage.persist(uCtx, deps.Pool, batch.OwnerID)
	}

	solvedQs, meta, err := SolveBeforeGrade(solveCtx, SolveBeforeGradeInput{
		Engine: deps.Engine, Ask: deps.AskOverride, Config: *modelCfg,
		PromptCacheKey: "hb:anchor:" + batch.ID, Pages: pages,
		PromptBody: promptBody, Instructions: batch.Instructions, HighRes: batch.HighRes,
		Tools: tools, ExecuteTool: execTool,
		OnMeta: recordAnchorMeta,
		OnProgress: func(text string) {
			_ = PublishBatchEvent(solveCtx, deps.Pool, BatchEventPayload{
				Type: "batch_draft", BatchID: batch.ID, Status: "solving", ProgressText: text,
			})
			if progressSink != nil {
				progressSink(text)
			}
		},
	})
	recordAnchorMeta(meta)
	persistAnchorUsage()
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(ctx, &leaseLost, deps.Pool, batch.ID, token, err, deps.RiverClient != nil)
	}
	stopHeartbeat()

	written, finalStatus, err := finalizeSolveAnchorReady(ctx, deps.Pool, batch.ID, sub.ID, token, solvedQs)
	if err != nil {
		return "", err
	}
	if written {
		progress := fmt.Sprintf("已完成 %d 题共享定锚", len(solvedQs))
		if finalStatus == "needs_confirmation" {
			progress = fmt.Sprintf("已完成 %d 题共享定锚，存在风险项待教师确认", len(solvedQs))
		}
		_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
			Type: "batch_draft", BatchID: batch.ID, Status: finalStatus,
			ProgressText: progress,
		})
		if finalStatus == "needs_confirmation" {
			return "needs_confirmation", nil
		}
		return "written", nil
	}
	return "superseded", nil
}

func loadSolveAnchorPages(
	ctx context.Context,
	deps *WorkerDeps,
	batch sqlcgen.Batch,
	sub sqlcgen.Submission,
	preRendered []agent.PageImage,
) ([]agent.PageImage, map[int]string, []string, error) {
	pageKeys := make(map[int]string)
	if len(preRendered) > 0 {
		// These images come directly from the just-completed render.
		setID := submissionSetID(sub.ID, sub.RenderedPageSetID)
		for _, p := range preRendered {
			pageKeys[p.Page] = SubmissionPageKey(setID, p.Page, "full")
		}
		return preRendered, pageKeys, nil, nil
	}
	if sub.PageCount > 0 {
		tryRes := func(res string) ([]agent.PageImage, bool, error) {
			total := 0
			out := make([]agent.PageImage, 0, sub.PageCount)
			for p := 1; p <= int(sub.PageCount); p++ {
				key, buf, err := deps.ReadSubmissionPageBytes(ctx, sub.ID, sub.RenderedPageSetID, p, res)
				if err != nil {
					return nil, false, err
				}
				b64 := base64.StdEncoding.EncodeToString(buf)
				total += len(b64)
				if total > SolveDocMaxBytes {
					return nil, true, nil
				}
				pageKeys[p] = key
				out = append(out, agent.PageImage{Page: p, Data: b64, MimeType: "image/jpeg"})
			}
			return out, false, nil
		}
		// Always prefer full resolution for batch-wide anchor solving regardless of batch.HighRes,
		// falling back to preview only when the submission exceeds SolveDocMaxBytes (128MB).
		pages, overflow, err := tryRes("full")
		if err != nil || overflow {
			clear(pageKeys)
			pages, overflow, err = tryRes("preview")
			if err != nil {
				return nil, nil, nil, err
			}
		}
		if overflow || len(pages) == 0 {
			return nil, nil, nil, errors.New("原卷超出渲染预算")
		}
		return pages, pageKeys, nil, nil
	}
	tmpSet := "anchor-" + sub.ID
	rendered, written, err := RenderSourcesToSubmissionStore(ctx, deps.PyTools, deps.Store, deps.WorkDir, tmpSet, sub.SourceFiles, deps.Logger)
	if err != nil {
		return nil, nil, written, err
	}
	pages := make([]agent.PageImage, 0, len(rendered))
	total := 0
	for _, rp := range rendered {
		data := rp.Base64Preview
		if len(rp.Base64Full) > 0 && total+len(rp.Base64Full) <= SolveDocMaxBytes {
			data = rp.Base64Full
		}
		total += len(data)
		if total > SolveDocMaxBytes {
			return nil, nil, written, errors.New("原卷超出渲染预算")
		}
		pageKeys[int(rp.PageIndex)] = rp.FullImageKey
		pages = append(pages, agent.PageImage{Page: int(rp.PageIndex), Data: data, MimeType: "image/jpeg"})
	}
	return pages, pageKeys, written, nil
}
