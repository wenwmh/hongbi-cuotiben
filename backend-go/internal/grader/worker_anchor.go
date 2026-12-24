package grader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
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
	err := w.RunAnchor(ctx, job.Args)
	if err != nil {
		return river.JobCancel(err)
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
	if hasFormalPaperRead(ctx, q, batch.PaperID) {
		return nil
	}
	ds := ParseDraftStandard(batch.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) == "" || derefStr(ds.SolvingToken) != args.Token {
		return nil
	}
	sub, err := q.GetSubmissionByID(ctx, args.SubmissionID)
	if err != nil || sub.BatchID != batch.ID {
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

func needsSolveBeforeGradeLive(ctx context.Context, q *sqlcgen.Queries, batch sqlcgen.GetBatchByIDRow) bool {
	if !batch.SolveBeforeGrade || strings.TrimSpace(batch.ReferenceText) != "" {
		return false
	}
	var refs []json.RawMessage
	_ = json.Unmarshal(batch.ReferenceFiles, &refs)
	if len(refs) > 0 {
		return false
	}
	return !hasFormalPaperRead(ctx, q, batch.PaperID)
}

// ExecuteSolveAnchor runs Solve-Before-Grade with a 30s lease heartbeat and 128MB page budget.
func ExecuteSolveAnchor(
	ctx context.Context,
	deps *WorkerDeps,
	batch sqlcgen.GetBatchByIDRow,
	sub sqlcgen.GetSubmissionByIDRow,
	token string,
	preRendered []agent.PageImage,
	progressSink func(text string),
) (string, error) {
	q := sqlcgen.New(deps.Pool)
	if hasFormalPaperRead(ctx, q, batch.PaperID) {
		return "superseded", nil
	}

	solveCtx, cancelSolve := context.WithCancel(ctx)
	defer cancelSolve()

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
					cancelSolve()
					return
				}
			}
		}
	}()
	defer stopHeartbeat()

	pages, pageKeys, err := loadSolveAnchorPages(solveCtx, deps, batch, sub, preRendered)
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(deps.Pool, batch.ID, token, err)
	}
	if solveCtx.Err() != nil {
		return "superseded", nil
	}

	modelCfg, err := ResolveModelConfig(solveCtx, q, deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "grade", true)
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(deps.Pool, batch.ID, token, err)
	}
	promptBody := ResolveGradePromptBody(solveCtx, q, batch.OwnerID, batch.PromptTemplateID)
	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: deps.PyTools, WorkDir: deps.WorkDir, PageSourceKeys: pageKeys, Logger: deps.Logger,
	})

	solvedQs, meta, err := SolveBeforeGrade(solveCtx, SolveBeforeGradeInput{
		Engine: deps.Engine, Ask: deps.AskOverride, Config: *modelCfg, Pages: pages,
		PromptBody: promptBody, Instructions: batch.Instructions, HighRes: batch.HighRes,
		Tools: tools, ExecuteTool: execTool,
		OnProgress: func(text string) {
			_ = PublishBatchEvent(solveCtx, deps.Pool, BatchEventPayload{
				Type: "batch_draft", BatchID: batch.ID, Status: "generating", ProgressText: text,
			})
			if progressSink != nil {
				progressSink(text)
			}
		},
	})
	if err != nil {
		stopHeartbeat()
		return handleSolveAnchorErr(deps.Pool, batch.ID, token, err)
	}
	if meta != nil && deps.RecordAuxUsage != nil {
		var cost float64
		if meta.CostUsd != nil {
			cost = *meta.CostUsd
		}
		deps.RecordAuxUsage(batch.OwnerID, agent.AIMeta{
			CallID: meta.CallID, Model: meta.Model, DurationMs: meta.DurationMs,
			InputTokens: meta.InputTokens, OutputTokens: meta.OutputTokens, CostUsd: cost,
		})
	}
	stopHeartbeat()

	written, err := finalizeSolveAnchorReady(ctx, deps.Pool, batch.ID, sub.ID, token, solvedQs)
	if err != nil {
		return "", err
	}
	if written {
		_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
			Type: "batch_draft", BatchID: batch.ID, Status: "ready",
			ProgressText: fmt.Sprintf("已完成 %d 题共享定锚", len(solvedQs)),
		})
		return "written", nil
	}
	return "superseded", nil
}

func loadSolveAnchorPages(
	ctx context.Context,
	deps *WorkerDeps,
	batch sqlcgen.GetBatchByIDRow,
	sub sqlcgen.GetSubmissionByIDRow,
	preRendered []agent.PageImage,
) ([]agent.PageImage, map[int]string, error) {
	pageKeys := make(map[int]string)
	setID := sub.ID
	if sub.RenderedPageSetID != nil && *sub.RenderedPageSetID != "" {
		setID = *sub.RenderedPageSetID
	}
	if len(preRendered) > 0 {
		for _, p := range preRendered {
			pageKeys[p.Page] = SubmissionPageKey(setID, p.Page, "full")
		}
		return preRendered, pageKeys, nil
	}
	if sub.PageCount > 0 {
		tryRes := func(res string) ([]agent.PageImage, bool, error) {
			total := 0
			out := make([]agent.PageImage, 0, sub.PageCount)
			for p := 1; p <= int(sub.PageCount); p++ {
				buf, err := ReadSubmissionPageBytes(ctx, deps.Store, sub.ID, sub.RenderedPageSetID, p, res)
				if err != nil {
					return nil, false, err
				}
				b64 := base64.StdEncoding.EncodeToString(buf)
				total += len(b64)
				if total > SolveDocMaxBytes {
					return nil, true, nil
				}
				pageKeys[p] = SubmissionPageKey(setID, p, "full")
				out = append(out, agent.PageImage{Page: p, Data: b64, MimeType: "image/jpeg"})
			}
			return out, false, nil
		}
		pref := "preview"
		if batch.HighRes {
			pref = "full"
		}
		pages, overflow, err := tryRes(pref)
		if err != nil {
			return nil, nil, err
		}
		if overflow && pref == "full" {
			pages, overflow, err = tryRes("preview")
			if err != nil {
				return nil, nil, err
			}
		}
		if overflow || len(pages) == 0 {
			return nil, nil, errors.New("原卷超出渲染预算")
		}
		return pages, pageKeys, nil
	}
	tmpSet := "anchor-" + sub.ID
	rendered, written, err := RenderSourcesToSubmissionStore(ctx, deps.PyTools, deps.Store, deps.WorkDir, tmpSet, sub.SourceFiles, deps.Logger)
	if err != nil {
		for _, k := range written {
			_ = deps.Store.Delete(context.Background(), k)
		}
		return nil, nil, err
	}
	pages := make([]agent.PageImage, 0, len(rendered))
	total := 0
	for _, rp := range rendered {
		data := rp.Base64Preview
		if batch.HighRes && len(rp.Base64Full) > 0 && total+len(rp.Base64Full) <= SolveDocMaxBytes {
			data = rp.Base64Full
		}
		total += len(data)
		if total > SolveDocMaxBytes {
			return nil, nil, errors.New("原卷超出渲染预算")
		}
		pageKeys[int(rp.PageIndex)] = rp.FullImageKey
		pages = append(pages, agent.PageImage{Page: int(rp.PageIndex), Data: data, MimeType: "image/jpeg"})
	}
	return pages, pageKeys, nil
}

func renewSolveLease(ctx context.Context, pool *pgxpool.Pool, batchID, token string) bool {
	renewCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	tx, err := pool.Begin(renewCtx)
	if err != nil {
		return true
	}
	defer func() { _ = tx.Rollback(renewCtx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockBatchByID(renewCtx, batchID)
	if err != nil {
		return false
	}
	if hasFormalPaperRead(renewCtx, q, live.PaperID) {
		return false
	}
	ds := ParseDraftStandard(live.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) != token {
		return false
	}
	ts := NextUpdatedAtISO(ds.UpdatedAt)
	ds.SolvingStartedAt = &ts
	ds.UpdatedAt = ts
	if err := q.UpdateBatchDraftStandard(renewCtx, sqlcgen.UpdateBatchDraftStandardParams{
		ID: batchID, DraftStandard: mustMarshalNoEscape(ds),
	}); err != nil {
		return true
	}
	_ = tx.Commit(renewCtx)
	return true
}

func finalizeSolveAnchorReady(ctx context.Context, pool *pgxpool.Pool, batchID, subID, token string, qs []DraftStandardQuestion) (bool, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockBatchByID(ctx, batchID)
	if err != nil {
		return false, err
	}
	if hasFormalPaperRead(ctx, q, live.PaperID) {
		return false, nil
	}
	ds := ParseDraftStandard(live.DraftStandard)
	if ds == nil || derefStr(ds.SolvingToken) != token {
		return false, nil
	}
	ts := NextUpdatedAtISO(ds.UpdatedAt)
	nextDS := DraftStandard{
		Status: "ready", SourceSubmissionID: &subID, SolvingToken: nil, SolvingOwner: nil,
		SolvingStartedAt: nil, GeneratedAt: &ts, UpdatedAt: ts, Error: nil, Questions: qs,
	}
	if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{
		ID: batchID, DraftStandard: mustMarshalNoEscape(nextDS),
	}); err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}

func handleSolveAnchorErr(pool *pgxpool.Pool, batchID, token string, runErr error) (string, error) {
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	safeErr := TruncateRunes(SanitizeDiagnosticText(runErr.Error()), 4000)
	marked := FailSolveAnchorTx(cleanupCtx, pool, batchID, token, safeErr) == nil
	if marked {
		return "", errors.New(safeErr)
	}
	return "superseded", nil
}

// FailSolveAnchorTx marks an active solving draft_standard as failed and notifies waiting workers.
func FailSolveAnchorTx(ctx context.Context, pool *pgxpool.Pool, batchID, expectedToken, reason string) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockBatchByID(ctx, batchID)
	if err != nil {
		return err
	}
	ds := ParseDraftStandard(live.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) != expectedToken {
		return errors.New("solving token superseded")
	}
	safeReason := TruncateRunes(SanitizeDiagnosticText(reason), 4000)
	ts := NextUpdatedAtISO(ds.UpdatedAt)
	ds.Status = "failed"
	ds.SolvingToken = nil
	ds.SolvingOwner = nil
	ds.SolvingStartedAt = nil
	ds.UpdatedAt = ts
	ds.Error = &safeReason
	if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{
		ID: batchID, DraftStandard: mustMarshalNoEscape(ds),
	}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
		Type: "batch_draft", BatchID: batchID, Status: "failed", ProgressText: "批次共享标准定锚失败",
	})
	return nil
}
