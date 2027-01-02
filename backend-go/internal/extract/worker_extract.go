package extract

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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	maxRenderedPageBytes = 16 * 1024 * 1024
	maxCroppedFigBytes   = 8 * 1024 * 1024
)

// ExtractPaperWorker executes "extract_paper" River jobs end-to-end.
type ExtractPaperWorker struct {
	river.WorkerDefaults[queue.ExtractPaperArgs]
	Pool           *pgxpool.Pool
	Box            *crypto.SecretBox
	Store          storage.Store
	PyTools        *pytools.Client
	Engine         *agent.ReActEngine
	RiverClient    *river.Client[pgx.Tx]
	WorkDir        string
	Logger         *slog.Logger
	RecordAuxUsage func(ownerID string, meta agent.AIMeta)
	// PostCommitHook is an optional hook invoked strictly after main DB commit (used by post-commit fault-injection tests #106).
	PostCommitHook func(ctx context.Context, paper sqlcgen.Paper) error
}

type renderedPageAsset struct {
	PageIndex       int32
	SourceFileIndex int32
	SourcePageNo    int32
	WidthPx         int32
	HeightPx        int32
	RotationDeg     int16
	PDFMatrix       []byte
	FullImageKey    string
	PreviewImageKey string
	WorkFullKey     string
	WorkPreviewKey  string
	Base64Full      string
}

type croppedFigureAsset struct {
	Key    string
	Audit  figures.QualityAudit
	Origin string
	BBox   *[4]float64
	Page   int32
}

func (w *ExtractPaperWorker) Work(ctx context.Context, job *river.Job[queue.ExtractPaperArgs]) error {
	runID := effectiveExtractJobRunID(job.EncodedArgs, job.ID)
	if err := w.RunPaperWithRunID(ctx, job.Args.PaperID, runID); err != nil {
		// Only cancel the River job when this run definitively transitioned the paper to terminal 'failed' state;
		// transient DB/claim/fail errors return raw err so River retries cleanly (#103 P0-2).
		if isTerminalExtractErr(err) {
			return river.JobCancel(err)
		}
		return err
	}
	return nil
}

// RunPaper executes extraction for paperID without a caller-provided runId (backward-compatible entrypoint).
func (w *ExtractPaperWorker) RunPaper(ctx context.Context, paperID string) error {
	return w.RunPaperWithRunID(ctx, paperID, "")
}

// RunPaperWithRunID executes extraction strictly scoped to (paperID, expectedRunID) with run/token isolation (#103)
// and strict pre-commit vs post-commit cleanup separation (#106).
func (w *ExtractPaperWorker) RunPaperWithRunID(ctx context.Context, paperID, expectedRunID string) error {
	if w.Pool == nil || w.Store == nil || w.PyTools == nil || w.Engine == nil {
		return errors.New("extract_paper worker dependencies not initialized")
	}
	q := sqlcgen.New(w.Pool)
	procToken := uuid.NewString()

	if terminal, terr := isPaperSetTerminal(ctx, w.Pool, []string{paperID}); terr != nil {
		return terr
	} else if terminal {
		return nil
	}

	claimed, runID, ok, err := w.claimPaperForRun(ctx, paperID, expectedRunID, procToken)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: claimed.ID, Status: "extracting", ProgressText: claimed.ProgressText,
		Progress: 5, Stage: "render", PageCount: claimed.PageCount,
		UpdatedAt: assets.FormatTime(claimed.UpdatedAt),
	})

	committed := false
	var writtenRunPageKeys, writtenFigureKeys []string
	// Pre-commit panic/early-return guard: cleans ONLY this run's private work pages & unreferenced figures (#106 P2-2).
	defer func() {
		if committed || (len(writtenRunPageKeys) == 0 && len(writtenFigureKeys) == 0) {
			return
		}
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		w.cleanupPrivateRunKeys(cCtx, paperID, writtenRunPageKeys)
		w.cleanupUnreferencedFigureKeys(cCtx, paperID, writtenFigureKeys)
	}()

	// Pre-commit rollback handler ONLY: strictly forbidden from running after main DB commit (#106).
	failPreCommit := func(runErr error) error {
		if committed {
			return nil
		}
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanupCancel()

		w.cleanupPrivateRunKeys(cleanupCtx, paperID, writtenRunPageKeys)
		writtenRunPageKeys = nil
		w.cleanupUnreferencedFigureKeys(cleanupCtx, paperID, writtenFigureKeys)
		writtenFigureKeys = nil

		if errors.Is(runErr, errExtractRunSuperseded) || errors.Is(runErr, errExtractPaperTerminal) {
			return nil
		}
		if isTransientExtractDBErr(runErr) {
			return runErr
		}
		if w.RiverClient != nil && (errors.Is(runErr, context.Canceled) || agent.IsTransientError(runErr)) {
			if !errors.Is(runErr, context.Canceled) {
				w.updateProgressForRun(cleanupCtx, paperID, runID, procToken, claimed.PageCount, "上游连接波动，正在自动退避重试…", 15, "extract")
			}
			return runErr
		}

		errMsg := truncateErrMsg(runErr.Error(), 500)
		failed, owned, ferr := failPaperForRun(cleanupCtx, w.Pool, paperID, runID, procToken, errMsg, claimed.UpdatedAt)
		if ferr != nil {
			if w.Logger != nil {
				w.Logger.Error("failed to mark paper as failed", "paperId", paperID, "runId", runID, "err", ferr)
			}
			// Never misclassify a DB failure as superseded: return raw runErr so River retries (#103 P0-2).
			return runErr
		}
		if !owned {
			// Genuinely superseded before failing: never publish stale failure event or fail a newer run.
			return nil
		}
		if failed != nil {
			if perr := PublishPaperEvent(cleanupCtx, w.Pool, PaperEventPayload{
				PaperID: failed.ID, Status: "failed", ProgressText: "", Progress: 0,
				Stage: "failed", Error: &errMsg, PageCount: failed.PageCount,
				UpdatedAt: assets.FormatTime(failed.UpdatedAt),
			}); perr != nil && w.Logger != nil {
				w.Logger.Error("failed to publish paper failed event", "paperId", paperID, "err", perr)
			}
		}
		return wrapTerminalExtractErr(runErr)
	}

	visualSources := filterVisualSources(claimed.SourceFiles)
	if len(visualSources) == 0 {
		return failPreCommit(errors.New("该试卷由 Word (.docx) 直接导入，无需视觉重提"))
	}
	visualAnswers := filterVisualSources(claimed.AnswerFiles)

	renderedPages, err := w.renderSourcesToStore(ctx, paperID, procToken, visualSources, false, &writtenRunPageKeys)
	if err != nil {
		return failPreCommit(fmt.Errorf("渲染原卷失败: %w", err))
	}
	if len(renderedPages) == 0 {
		return failPreCommit(errors.New("未渲染出任何有效试卷页面"))
	}

	var refImages []agent.PageImage
	if len(visualAnswers) > 0 {
		if ansPages, aerr := w.renderSourcesToStore(ctx, paperID, procToken, visualAnswers, true, nil); aerr == nil {
			for _, ap := range ansPages {
				refImages = append(refImages, agent.PageImage{
					Page: int(ap.PageIndex), Data: ap.Base64Full, MimeType: "image/jpeg",
				})
			}
		}
	}

	pageCount := int32(len(renderedPages))
	w.updateProgressForRun(ctx, paperID, runID, procToken, pageCount, fmt.Sprintf("原卷渲染完成（共 %d 页），准备 AI 提取", pageCount), 20, "extract")

	modelCfg, err := ResolveModelConfig(ctx, q, w.Box, claimed.OwnerID, "", "paper", true)
	if err != nil {
		return failPreCommit(err)
	}
	promptBody := ResolveExtractPromptBody(ctx, w.Pool, claimed.OwnerID, claimed.Subject, claimed.PromptTemplateID)

	pageKeyBySourcePage := make(map[int]string, len(renderedPages))
	agentPages := make([]agent.PageImage, 0, len(renderedPages))
	for _, rp := range renderedPages {
		pageKeyBySourcePage[int(rp.PageIndex)] = rp.WorkFullKey
		agentPages = append(agentPages, agent.PageImage{
			Page: int(rp.PageIndex), Data: rp.Base64Full, MimeType: "image/jpeg",
		})
	}
	isMultiImageUpload := len(visualSources) > 1 && allImageSources(visualSources)

	extractedRows, err := ExtractPaperPages(ctx, ExtractPaperInput{
		Engine:             w.Engine,
		Config:             *modelCfg,
		PyTools:            w.PyTools,
		Pages:              agentPages,
		References:         refImages,
		PromptBody:         promptBody,
		AutoSortPages:      isMultiImageUpload,
		CropReferenceImage: w.cropReference(pageKeyBySourcePage),
		OnMeta: func(m agent.AIMeta) {
			if m.CallID == "" {
				m.CallID = uuid.NewString()
			}
			persistExtractUsageEvent(ctx, w.Pool, claimed.OwnerID, m)
			if w.RecordAuxUsage != nil {
				w.RecordAuxUsage(claimed.OwnerID, m)
			}
		},
		OnProgress: func(msg string) {
			w.updateProgressForRun(ctx, paperID, runID, procToken, -1, msg, 55, "extract")
		},
	})
	if err != nil {
		return failPreCommit(err)
	}

	w.updateProgressForRun(ctx, paperID, runID, procToken, pageCount, "正在裁剪配图并校验空间质量…", 80, "crop")
	plannedPoolQIDs := w.prePlanPoolQuestionIDs(ctx, q, paperID, extractedRows)
	crops, cropKeys := w.cropExtractedFigures(ctx, paperID, extractedRows, pageKeyBySourcePage, plannedPoolQIDs)
	writtenFigureKeys = append(writtenFigureKeys, cropKeys...)

	w.updateProgressForRun(ctx, paperID, runID, procToken, pageCount, "正在整理题单并生成整卷 LaTeX", 92, "persist")
	savedPaper, qCount, err := w.persistExtractedPaperTx(ctx, claimed, runID, procToken, renderedPages, extractedRows, crops)
	if err != nil {
		return failPreCommit(err)
	}

	// Main transaction committed and paper is now 'done': strictly decoupled post-commit phase (#106).
	committed = true
	w.runPostCommit(ctx, savedPaper, qCount, writtenRunPageKeys, writtenFigureKeys)
	return nil
}

func (w *ExtractPaperWorker) cropReference(pageKeyBySourcePage map[int]string) func(context.Context, int, [4]float64) (*agent.PageImage, error) {
	return func(c context.Context, page int, box [4]float64) (*agent.PageImage, error) {
		raw, cerr := w.cropPageBoxZeroCopy(c, pageKeyBySourcePage[page], box, pytools.CropRaw, false)
		if cerr != nil || len(raw) == 0 {
			return nil, cerr
		}
		return &agent.PageImage{
			Page: page, Data: base64.StdEncoding.EncodeToString(raw),
			MimeType: "image/jpeg", Label: "原题局部配图参考",
		}, nil
	}
}

func (w *ExtractPaperWorker) runPostCommit(ctx context.Context, savedPaper sqlcgen.Paper, qCount int, writtenRunPageKeys, writtenFigureKeys []string) {
	if err := PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: savedPaper.ID, Status: "done", ProgressText: "提取完成",
		Progress: 100, Stage: "done", PageCount: savedPaper.PageCount,
		QuestionCount: qCount, UpdatedAt: assets.FormatTime(savedPaper.UpdatedAt),
	}); err != nil && w.Logger != nil {
		w.Logger.Warn("post-commit paper done event failed (committed paper preserved)", "paperId", savedPaper.ID, "err", err)
	}
	if w.PostCommitHook != nil {
		if err := w.PostCommitHook(ctx, savedPaper); err != nil && w.Logger != nil {
			w.Logger.Warn("post-commit hook failed (committed paper & figures preserved)", "paperId", savedPaper.ID, "err", err)
		}
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Remove temporary per-run working pages (canonical pages already published) & zero-ref figures only.
	w.cleanupPrivateRunKeys(cleanupCtx, savedPaper.ID, writtenRunPageKeys)
	w.cleanupUnreferencedFigureKeys(cleanupCtx, savedPaper.ID, writtenFigureKeys)
}

func (w *ExtractPaperWorker) prePlanPoolQuestionIDs(ctx context.Context, q *sqlcgen.Queries, paperID string, rows []ExtractedQuestionRow) []string {
	planned := make([]string, len(rows))
	oldPQs, err := q.ListPaperQuestionsByPaperID(ctx, paperID)
	oldQueuesByNorm := make(map[string][]string)
	if err == nil {
		oldQIDs := make([]string, 0, len(oldPQs))
		for _, pq := range oldPQs {
			if pq.QuestionID != "" {
				oldQIDs = append(oldQIDs, pq.QuestionID)
			}
		}
		refs, _ := loadReferencedPoolQuestionIDs(ctx, w.Pool, oldQIDs)
		for _, pq := range oldPQs {
			if pq.QuestionID != "" && !refs[pq.QuestionID] {
				if existing, gerr := q.GetQuestionByID(ctx, pq.QuestionID); gerr == nil && existing.UsageCount <= 1 && !isProtectedPoolQuestion(existing.PoolStatus, existing.AnswerSource) {
					nk := NormalizeQuestionNo(pq.No)
					oldQueuesByNorm[nk] = append(oldQueuesByNorm[nk], existing.ID)
				}
			}
		}
	}
	for i, r := range rows {
		normNo := NormalizeQuestionNo(r.No)
		if queue := oldQueuesByNorm[normNo]; len(queue) > 0 {
			planned[i] = queue[0]
			oldQueuesByNorm[normNo] = queue[1:]
		} else {
			planned[i] = uuid.NewString()
		}
	}
	return planned
}

func (w *ExtractPaperWorker) renderSourcesToStore(
	ctx context.Context,
	paperID, procToken string,
	sources []figures.SourceFile,
	isAnswer bool,
	writtenRunKeys *[]string,
) ([]renderedPageAsset, error) {
	var all []renderedPageAsset
	pageIdx := int32(0)
	for fileIdx, src := range sources {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pages, err := w.renderSingleSourceToStore(ctx, paperID, procToken, fileIdx, src, isAnswer, &pageIdx, writtenRunKeys)
		if err != nil {
			return nil, err
		}
		all = append(all, pages...)
	}
	return all, nil
}

func (w *ExtractPaperWorker) renderSingleSourceToStore(
	ctx context.Context,
	paperID, procToken string,
	fileIdx int,
	src figures.SourceFile,
	isAnswer bool,
	pageIdx *int32,
	writtenRunKeys *[]string,
) ([]renderedPageAsset, error) {
	outDirRel := filepath.ToSlash(filepath.Join("render", paperID, uuid.NewString()))
	defer assets.RemoveWorkPath(w.WorkDir, outDirRel, true, w.Logger)

	resp, err := w.PyTools.PDFRenderToDir(ctx, pytools.PDFRenderToDirRequest{
		SourceKey: src.Key,
		OutputDir: outDirRel,
		Mime:      src.Mime,
	})
	if err != nil {
		return nil, err
	}
	out := make([]renderedPageAsset, 0, len(resp.Pages))
	for _, pm := range resp.Pages {
		*pageIdx++
		fullBytes, err := assets.ReadWorkFileLimited(w.WorkDir, outDirRel, pm.FullRelPath, false, maxRenderedPageBytes)
		if err != nil {
			return nil, fmt.Errorf("read rendered full page %d: %w", pm.Page, err)
		}
		prevBytes, err := assets.ReadWorkFileLimited(w.WorkDir, outDirRel, pm.PreviewRelPath, false, maxRenderedPageBytes)
		if err != nil {
			prevBytes = fullBytes
		}
		fullKey := assets.PageKey("paper", paperID, int(*pageIdx), "full")
		prevKey := assets.PageKey("paper", paperID, int(*pageIdx), "preview")
		workFullKey := fmt.Sprintf("papers/%s/pages/runs/%s/page-%d-full.jpg", paperID, procToken, *pageIdx)
		workPrevKey := fmt.Sprintf("papers/%s/pages/runs/%s/page-%d-preview.jpg", paperID, procToken, *pageIdx)
		if !isAnswer {
			if err := w.Store.Put(ctx, workFullKey, fullBytes); err != nil {
				return nil, err
			}
			if writtenRunKeys != nil {
				*writtenRunKeys = append(*writtenRunKeys, workFullKey)
			}
			if err := w.Store.Put(ctx, workPrevKey, prevBytes); err != nil {
				return nil, err
			}
			if writtenRunKeys != nil {
				*writtenRunKeys = append(*writtenRunKeys, workPrevKey)
			}
		}
		matRaw, _ := json.Marshal(pm.PDFMatrix)
		rot := normalizeRotDeg(pm.RotationDeg)
		out = append(out, renderedPageAsset{
			PageIndex: *pageIdx, SourceFileIndex: int32(fileIdx), SourcePageNo: int32(max(1, pm.Page)),
			WidthPx: int32(max(1, pm.WidthPx)), HeightPx: int32(max(1, pm.HeightPx)),
			RotationDeg: rot, PDFMatrix: matRaw, FullImageKey: fullKey, PreviewImageKey: prevKey,
			WorkFullKey: workFullKey, WorkPreviewKey: workPrevKey,
			Base64Full: base64.StdEncoding.EncodeToString(fullBytes),
		})
	}
	return out, nil
}

func persistExtractUsageEvent(ctx context.Context, pool *pgxpool.Pool, ownerID string, meta agent.AIMeta) {
	if pool == nil || strings.TrimSpace(ownerID) == "" {
		return
	}
	callID := strings.TrimSpace(meta.CallID)
	if callID == "" {
		callID = uuid.NewString()
	}
	cCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = pool.Exec(cCtx, `
		INSERT INTO ai_usage_events
			(call_id, owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd)
		SELECT $1, id, CASE WHEN role='student' THEN 'student' ELSE 'extract' END, $3, $4, $5, $6, NULLIF($7::float8, 0)
		FROM users WHERE id = $2
		ON CONFLICT (call_id) DO NOTHING`,
		callID, ownerID, meta.Model,
		max(int64(0), meta.InputTokens),
		max(int64(0), min(meta.InputTokens, meta.CachedInputTokens)),
		max(int64(0), meta.OutputTokens),
		max(0.0, meta.CostUsd),
	)
}
