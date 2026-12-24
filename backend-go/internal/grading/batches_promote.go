package grading

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type promotePaperReq struct {
	SubmissionID        *string          `json:"submissionId"`
	FromDraft           bool             `json:"fromDraft"`
	Title               *string          `json:"title"`
	Subject             string           `json:"subject"`
	ExtractWithAi       bool             `json:"extractWithAi"`
	SourceKind          string           `json:"sourceKind"`
	OverrideSourceFiles []uploadFileJSON `json:"overrideSourceFiles"`
}

func (s *Service) handlePromotePaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	if s.store == nil {
		return errConflict("存储服务未配置")
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}

	paperID := uuid.NewString()
	var req promotePaperReq
	var writtenKeys []string
	var copiedSources []SourceAsset
	cleanupWritten := func() {
		for _, k := range writtenKeys {
			_ = s.store.Delete(context.Background(), k)
		}
	}

	if isMultipartRequest(r) {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		up, err := streamMultipartUpload(w, r, s.store, streamMultipartOpts{
			StoragePrefix: "originals/paper/" + paperID,
			AllowedFields: map[string]bool{"overrideSourceFiles": true},
			MinFiles:      0,
			MaxFiles:      assets.MaxUploadFiles,
			MaxTotalBytes: assets.MaxTotalUploadBytes,
		})
		if err != nil {
			return err
		}
		for _, f := range up.Files {
			writtenKeys = append(writtenKeys, f.Asset.Key)
			copiedSources = append(copiedSources, f.Asset)
		}
		rawMeta := strings.TrimSpace(up.Fields["metadata"])
		if rawMeta == "" {
			cleanupWritten()
			return errBadRequest("表单元数据 JSON 格式无效")
		}
		if err := decodeStrictBytes([]byte(rawMeta), &req); err != nil {
			cleanupWritten()
			return err
		}
		if req.OverrideSourceFiles != nil {
			cleanupWritten()
			return errBadRequest("请通过文件字段上传空白原卷")
		}
	} else {
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
			return err
		}
		if len(req.OverrideSourceFiles) > 0 {
			if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
				return err
			}
			persisted, _, err := decodeAndPersistJSONUploads(r.Context(), s.store, "originals/paper/"+paperID, req.OverrideSourceFiles)
			if err != nil {
				return err
			}
			for _, f := range persisted {
				writtenKeys = append(writtenKeys, f.Key)
			}
			copiedSources = persisted
		}
	}

	if req.SourceKind == "" {
		req.SourceKind = "library"
	}
	if req.SourceKind != "library" && req.SourceKind != "draft" {
		cleanupWritten()
		return errBadRequest("数据校验失败")
	}
	if req.SubmissionID == nil && !req.FromDraft && !req.ExtractWithAi {
		cleanupWritten()
		return errBadRequest("请指定源答卷、选择从草稿标准固化，或启用高保真提取入库")
	}
	if req.SubmissionID != nil && !validIDRe.MatchString(*req.SubmissionID) {
		cleanupWritten()
		return errBadRequest("数据校验失败")
	}
	if req.ExtractWithAi {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			cleanupWritten()
			return err
		}
	}

	if b.PaperID != nil {
		if pp, pErr := s.q.GetPaperByID(r.Context(), *b.PaperID); pErr == nil && !isAutoDraftPaper(&pp) {
			cleanupWritten()
			return errConflict("当前批次已关联结构化试卷，请勿重复固化")
		}
	}
	if !req.ExtractWithAi && req.FromDraft {
		ds := parseDraftStandard(b.DraftStandard)
		if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
			cleanupWritten()
			return errConflict("请先生成或编辑好批次共享草稿标准后再固化为标准试卷")
		}
	}

	var preSub *sqlcgen.Submission
	copiedPageCount := 0
	if len(copiedSources) == 0 {
		var err error
		preSub, err = s.selectPromoteSeedSubmission(r.Context(), b, req.SubmissionID, req.ExtractWithAi)
		if err != nil {
			cleanupWritten()
			return err
		}
		for i, f := range parseSourceAssets(preSub.SourceFiles) {
			ext := ""
			if dot := strings.LastIndex(f.Key, "."); dot >= 0 {
				ext = f.Key[dot:]
			}
			dstKey := fmt.Sprintf("originals/paper/%s/%d-%s%s", paperID, i, uuid.NewString(), ext)
			data, gErr := s.store.Get(r.Context(), f.Key, assets.MaxPDFSingleFileBytes)
			if gErr != nil {
				cleanupWritten()
				return gErr
			}
			writtenKeys = append(writtenKeys, dstKey)
			if pErr := s.store.Put(r.Context(), dstKey, data); pErr != nil {
				cleanupWritten()
				return pErr
			}
			f.Key = dstKey
			copiedSources = append(copiedSources, f)
		}
		setID := preSub.ID
		if preSub.RenderedPageSetID != nil && *preSub.RenderedPageSetID != "" {
			setID = *preSub.RenderedPageSetID
		}
		for p := 1; p <= int(preSub.PageCount); p++ {
			okPage := true
			for _, res := range []string{"preview", "full"} {
				srcKey := pageStorageKey("submission", setID, p, res)
				dstKey := pageStorageKey("paper", paperID, p, res)
				buf, gErr := s.store.Get(r.Context(), srcKey, 16*1024*1024)
				if gErr != nil {
					if !req.ExtractWithAi {
						cleanupWritten()
						return gErr
					}
					okPage = false
					break
				}
				writtenKeys = append(writtenKeys, dstKey)
				if pErr := s.store.Put(r.Context(), dstKey, buf); pErr != nil {
					cleanupWritten()
					return pErr
				}
			}
			if !okPage {
				copiedPageCount = 0
				break
			}
			copiedPageCount = p
		}
	}

	if req.ExtractWithAi {
		out, retiredFigs, err := s.promoteExtractWithAiTx(r.Context(), b.ID, paperID, req, copiedSources, copiedPageCount)
		if err != nil {
			cleanupWritten()
			return err
		}
		s.cleanupRetiredAssets(context.Background(), retiredFigs, nil, nil, []string{b.OwnerID})
		s.bridge.WriteJSON(w, http.StatusCreated, out)
		return nil
	}

	out, retiredFigs, retiredCorrs, err := s.promoteFastTx(r.Context(), b.ID, paperID, preSub.ID, req, copiedSources, copiedPageCount)
	if err != nil {
		cleanupWritten()
		return err
	}
	s.cleanupRetiredAssets(context.Background(), retiredFigs, retiredCorrs, nil, []string{b.OwnerID})
	s.bridge.WriteJSON(w, http.StatusCreated, out)
	return nil
}

func (s *Service) selectPromoteSeedSubmission(
	ctx context.Context,
	b sqlcgen.Batch,
	submissionID *string,
	extractWithAi bool,
) (*sqlcgen.Submission, error) {
	if submissionID != nil {
		sub, err := s.q.GetSubmissionByID(ctx, *submissionID)
		if err != nil || sub.BatchID != b.ID {
			return nil, errConflict("答卷不存在或不属于当前批次")
		}
		if !extractWithAi && sub.Status != "done" {
			return nil, errConflict("请等待该答卷批改完成后再固化为标准试卷")
		}
		if len(parseSourceAssets(sub.SourceFiles)) == 0 {
			return nil, errConflict("所选答卷缺少原卷文件")
		}
		return &sub, nil
	}
	if ds := parseDraftStandard(b.DraftStandard); ds != nil && ds.SourceSubmissionID != nil {
		if sub, err := s.q.GetSubmissionByID(ctx, *ds.SourceSubmissionID); err == nil && sub.BatchID == b.ID && sub.Status == "done" {
			return &sub, nil
		}
	}
	doneSubs, _ := s.q.ListSubmissionsByBatchIDAndStatus(ctx, sqlcgen.ListSubmissionsByBatchIDAndStatusParams{
		BatchID: b.ID, Status: "done",
	})
	if len(doneSubs) > 0 {
		sort.Slice(doneSubs, func(i, j int) bool {
			if extractWithAi {
				if doneSubs[i].NeedsReviewCount != doneSubs[j].NeedsReviewCount {
					return doneSubs[i].NeedsReviewCount < doneSubs[j].NeedsReviewCount
				}
				si, sj := -1.0, -1.0
				if doneSubs[i].TotalScore != nil {
					si = *doneSubs[i].TotalScore
				}
				if doneSubs[j].TotalScore != nil {
					sj = *doneSubs[j].TotalScore
				}
				if si != sj {
					return si > sj
				}
			}
			if !doneSubs[i].CreatedAt.Equal(doneSubs[j].CreatedAt) {
				return doneSubs[i].CreatedAt.Before(doneSubs[j].CreatedAt)
			}
			return doneSubs[i].ID < doneSubs[j].ID
		})
		return &doneSubs[0], nil
	}
	if extractWithAi {
		allSubs, _ := s.q.ListSubmissionsByBatchID(ctx, b.ID)
		for i := range allSubs {
			if len(parseSourceAssets(allSubs[i].SourceFiles)) > 0 {
				return &allSubs[i], nil
			}
		}
	}
	if extractWithAi {
		return nil, errConflict("请先上传空白原卷或至少 1 份答卷后再发起高保真提取入库")
	}
	return nil, errConflict("请先完成至少 1 份答卷批改作为原卷底图后再固化为标准试卷")
}

func (s *Service) promoteExtractWithAiTx(
	ctx context.Context,
	batchID, paperID string,
	req promotePaperReq,
	sources []SourceAsset,
	pageCount int,
) (map[string]any, []string, error) {
	var retiredFigs []string
	res, err := withTransientRetry(ctx, func() (map[string]any, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		liveBatch, err := qtx.LockBatchByID(ctx, batchID)
		if err != nil {
			return nil, errConflict("批次不存在")
		}
		oldDraftID := liveBatch.PaperID
		if oldDraftID != nil {
			op, pErr := qtx.LockPaperByID(ctx, *oldDraftID)
			if pErr == nil && !isAutoDraftPaper(&op) {
				return nil, errConflict("当前批次已关联结构化试卷，请勿重复固化")
			}
		}
		ts := s.now()
		paperTitle := liveBatch.Title
		if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
			paperTitle = strings.TrimSpace(*req.Title)
		}
		progressText := "等待高保真提取"
		if len(req.OverrideSourceFiles) > 0 {
			progressText = "已上传空白原卷，等待高保真提取"
		}
		paper, err := qtx.InsertPaper(ctx, sqlcgen.InsertPaperParams{
			ID: paperID, OwnerID: liveBatch.OwnerID, Title: paperTitle, Subject: req.Subject,
			SourceFiles: mustJSON(sources), AnswerFiles: []byte("[]"),
			PageCount: int32(pageCount), Status: "queued", ProgressText: progressText,
			FullLatex: "", SourceKind: req.SourceKind, CreatedAt: ts, UpdatedAt: ts,
		})
		if err != nil {
			return nil, err
		}
		nextDraft := liveBatch.DraftStandard
		if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && (ds.Status == "solving" || ds.Status == "generating") {
			nextDraft = nil
		}
		updatedBatch, err := qtx.UpdateBatch(ctx, sqlcgen.UpdateBatchParams{
			ID: liveBatch.ID, Title: liveBatch.Title, PaperID: &paper.ID,
			ProviderID: liveBatch.ProviderID, PromptTemplateID: liveBatch.PromptTemplateID,
			HighRes: liveBatch.HighRes, SolveBeforeGrade: liveBatch.SolveBeforeGrade,
			RecheckMode: liveBatch.RecheckMode, Instructions: liveBatch.Instructions,
			Published: liveBatch.Published, ShowAnswers: liveBatch.ShowAnswers, DraftStandard: nextDraft,
		})
		if err != nil {
			return nil, err
		}
		if oldDraftID != nil {
			_ = cleanupOrphanedAutoDraftPaperTx(ctx, qtx, oldDraftID, liveBatch.ID, ts, &retiredFigs)
		}
		if err := s.enqueueExtractPaperTx(ctx, tx, paper.ID, paper.OwnerID); err != nil {
			return nil, err
		}
		if err := publishPaperEventTx(ctx, tx, paper); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return map[string]any{
			"paper":         toPaperView(paper),
			"questionCount": 0,
			"batch":         toBatchView(updatedBatch, false),
			"matched":       0,
		}, nil
	})
	return res, retiredFigs, err
}
