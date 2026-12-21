package extract

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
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
	Base64Full      string
}

type croppedFigureAsset struct {
	Key   string
	Audit figures.QualityAudit
}

func (w *ExtractPaperWorker) Work(ctx context.Context, job *river.Job[queue.ExtractPaperArgs]) error {
	return w.RunPaper(ctx, job.Args.PaperID)
}

// RunPaper executes extraction for paperID (callable from River worker or integration tests).
func (w *ExtractPaperWorker) RunPaper(ctx context.Context, paperID string) error {
	if w.Pool == nil || w.Store == nil || w.PyTools == nil || w.Engine == nil {
		return errors.New("extract_paper worker dependencies not initialized")
	}
	q := sqlcgen.New(w.Pool)

	claimed, err := q.ClaimPaperForExtraction(ctx, sqlcgen.ClaimPaperForExtractionParams{
		ID:           paperID,
		ProgressText: "正在渲染原卷页面…",
		UpdatedAt:    nextMonotonicTime(),
	})
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: claimed.ID, Status: "extracting", ProgressText: claimed.ProgressText,
		Progress: 5, Stage: "render", PageCount: claimed.PageCount,
		UpdatedAt: assets.FormatTime(claimed.UpdatedAt),
	})

	var writtenKeys []string
	failPaper := func(runErr error) error {
		for _, k := range writtenKeys {
			_ = w.Store.Delete(ctx, k)
		}
		errMsg := truncateErrMsg(runErr.Error(), 500)
		if failed, ferr := q.FailPaperIfExtracting(ctx, sqlcgen.FailPaperIfExtractingParams{
			ID: paperID, Error: &errMsg, UpdatedAt: nextMonotonicTime(claimed.UpdatedAt),
		}); ferr == nil {
			_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
				PaperID: failed.ID, Status: "failed", ProgressText: "", Progress: 0,
				Stage: "failed", Error: &errMsg, PageCount: failed.PageCount,
				UpdatedAt: assets.FormatTime(failed.UpdatedAt),
			})
		}
		return runErr
	}

	visualSources := filterVisualSources(claimed.SourceFiles)
	if len(visualSources) == 0 {
		return failPaper(errors.New("该试卷由 Word (.docx) 直接导入，无需视觉重提"))
	}
	visualAnswers := filterVisualSources(claimed.AnswerFiles)

	renderedPages, err := w.renderSourcesToStore(ctx, paperID, visualSources, false)
	if err != nil {
		return failPaper(fmt.Errorf("渲染原卷失败: %w", err))
	}
	if len(renderedPages) == 0 {
		return failPaper(errors.New("未渲染出任何有效试卷页面"))
	}

	var refImages []agent.PageImage
	if len(visualAnswers) > 0 {
		if ansPages, aerr := w.renderSourcesToStore(ctx, paperID, visualAnswers, true); aerr == nil {
			for _, ap := range ansPages {
				refImages = append(refImages, agent.PageImage{
					Page: int(ap.PageIndex), Data: ap.Base64Full, MimeType: "image/jpeg",
				})
			}
		}
	}

	if err := w.persistDocumentPagesOnly(ctx, paperID, renderedPages); err != nil {
		return failPaper(err)
	}
	pageCount := int32(len(renderedPages))
	w.updateProgress(ctx, paperID, pageCount, fmt.Sprintf("原卷渲染完成（共 %d 页），准备 AI 提取", pageCount), 20, "extract")

	modelCfg, err := ResolveModelConfig(ctx, q, w.Box, claimed.OwnerID, "", "paper", true)
	if err != nil {
		return failPaper(err)
	}
	promptBody := ResolveExtractPromptBody(ctx, q, claimed.OwnerID, claimed.PromptTemplateID)

	pageKeyByNum := make(map[int]string, len(renderedPages))
	agentPages := make([]agent.PageImage, 0, len(renderedPages))
	for _, rp := range renderedPages {
		pageKeyByNum[int(rp.PageIndex)] = rp.FullImageKey
		agentPages = append(agentPages, agent.PageImage{
			Page: int(rp.PageIndex), Data: rp.Base64Full, MimeType: "image/jpeg",
		})
	}
	isMultiImageUpload := len(visualSources) > 1 && allImageSources(visualSources)

	extractedRows, err := ExtractPaperPages(ctx, ExtractPaperInput{
		Engine:        w.Engine,
		Config:        *modelCfg,
		PyTools:       w.PyTools,
		Pages:         agentPages,
		References:    refImages,
		PromptBody:    promptBody,
		AutoSortPages: isMultiImageUpload,
		CropReferenceImage: func(c context.Context, page int, box [4]float64) (*agent.PageImage, error) {
			raw, cerr := w.cropPageBoxZeroCopy(c, pageKeyByNum[page], box, "raw_manual", false)
			if cerr != nil || len(raw) == 0 {
				return nil, cerr
			}
			return &agent.PageImage{
				Page: page, Data: base64.StdEncoding.EncodeToString(raw),
				MimeType: "image/jpeg", Label: "原题局部配图参考",
			}, nil
		},
		OnMeta: func(m agent.AIMeta) {
			if w.RecordAuxUsage != nil {
				w.RecordAuxUsage(claimed.OwnerID, m)
			}
		},
		OnProgress: func(msg string) {
			w.updateProgress(ctx, paperID, -1, msg, 55, "extract")
		},
	})
	if err != nil {
		return failPaper(err)
	}

	w.updateProgress(ctx, paperID, pageCount, "正在裁剪配图并校验空间质量…", 80, "crop")
	crops, cropKeys := w.cropExtractedFigures(ctx, paperID, extractedRows, pageKeyByNum)
	writtenKeys = append(writtenKeys, cropKeys...)

	w.updateProgress(ctx, paperID, pageCount, "正在整理题单并生成整卷 LaTeX", 92, "persist")
	savedPaper, qCount, err := w.persistExtractedPaperTx(ctx, claimed, renderedPages, extractedRows, crops)
	if err != nil {
		return failPaper(err)
	}

	_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: savedPaper.ID, Status: "done", ProgressText: "提取完成",
		Progress: 100, Stage: "done", PageCount: savedPaper.PageCount,
		QuestionCount: qCount, UpdatedAt: assets.FormatTime(savedPaper.UpdatedAt),
	})
	return nil
}

func (w *ExtractPaperWorker) updateProgress(ctx context.Context, paperID string, pageCount int32, text string, pct int, stage string) {
	q := sqlcgen.New(w.Pool)
	updated, err := q.UpdatePaperProgressIfStatus(ctx, sqlcgen.UpdatePaperProgressIfStatusParams{
		ID: paperID, Column2: pageCount, ProgressText: text,
		UpdatedAt: nextMonotonicTime(), Status: "extracting",
	})
	if err != nil {
		return
	}
	_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: updated.ID, Status: "extracting", ProgressText: updated.ProgressText,
		Progress: pct, Stage: stage, PageCount: updated.PageCount,
		UpdatedAt: assets.FormatTime(updated.UpdatedAt),
	})
}

func (w *ExtractPaperWorker) renderSourcesToStore(ctx context.Context, paperID string, sources []figures.SourceFile, isAnswer bool) ([]renderedPageAsset, error) {
	var all []renderedPageAsset
	pageIdx := int32(0)
	for fileIdx, src := range sources {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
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
		for _, pm := range resp.Pages {
			pageIdx++
			fullBytes, err := assets.ReadWorkFileLimited(w.WorkDir, outDirRel, pm.FullRelPath, false, maxRenderedPageBytes)
			if err != nil {
				return nil, fmt.Errorf("read rendered full page %d: %w", pm.Page, err)
			}
			prevBytes, err := assets.ReadWorkFileLimited(w.WorkDir, outDirRel, pm.PreviewRelPath, false, maxRenderedPageBytes)
			if err != nil {
				prevBytes = fullBytes
			}
			fullKey := fmt.Sprintf("papers/%s/pages/page-%d-full.jpg", paperID, pageIdx)
			prevKey := fmt.Sprintf("papers/%s/pages/page-%d-preview.jpg", paperID, pageIdx)
			if !isAnswer {
				if err := w.Store.Put(ctx, fullKey, fullBytes); err != nil {
					return nil, err
				}
				if err := w.Store.Put(ctx, prevKey, prevBytes); err != nil {
					return nil, err
				}
			}
			matRaw, _ := json.Marshal(pm.PDFMatrix)
			rot := normalizeRotDeg(pm.RotationDeg)
			all = append(all, renderedPageAsset{
				PageIndex: pageIdx, SourceFileIndex: int32(fileIdx), SourcePageNo: int32(max(1, pm.Page)),
				WidthPx: int32(max(1, pm.WidthPx)), HeightPx: int32(max(1, pm.HeightPx)),
				RotationDeg: rot, PDFMatrix: matRaw, FullImageKey: fullKey, PreviewImageKey: prevKey,
				Base64Full: base64.StdEncoding.EncodeToString(fullBytes),
			})
		}
	}
	return all, nil
}
