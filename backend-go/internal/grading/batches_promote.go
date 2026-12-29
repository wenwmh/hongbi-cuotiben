package grading

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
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
	committed := false
	cleanupWritten := func() {
		for _, k := range writtenKeys {
			_ = s.store.Delete(context.Background(), k)
		}
	}
	defer func() {
		if !committed {
			cleanupWritten()
		}
	}()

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

	hasOverrideFiles := len(copiedSources) > 0
	if req.Title != nil {
		tr := strings.TrimSpace(*req.Title)
		if tr == "" || len([]rune(tr)) > 200 || !noNul(tr) {
			return errBadRequest("数据校验失败")
		}
		req.Title = &tr
	}
	if !noNul(req.Subject) || len([]rune(req.Subject)) > 200 {
		return errBadRequest("数据校验失败")
	}
	if req.SourceKind == "" {
		req.SourceKind = "library"
	}
	if req.SourceKind != "library" && req.SourceKind != "draft" {
		return errBadRequest("数据校验失败")
	}
	if req.SubmissionID == nil && !req.FromDraft && !req.ExtractWithAi {
		return errBadRequest("请指定源答卷、选择从草稿标准固化，或启用高保真提取入库")
	}
	if req.SubmissionID != nil && !validIDRe.MatchString(*req.SubmissionID) {
		return errBadRequest("数据校验失败")
	}
	if req.ExtractWithAi {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			return err
		}
	}

	if b.PaperID != nil {
		if pp, pErr := s.q.GetPaperByID(r.Context(), *b.PaperID); pErr == nil && !isAutoDraftPaper(&pp) {
			return errConflict("当前批次已关联结构化试卷，请勿重复固化")
		}
	}
	if !req.ExtractWithAi && req.FromDraft {
		ds := parseDraftStandard(b.DraftStandard)
		if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
			return errConflict("请先生成或编辑好批次共享草稿标准后再固化为标准试卷")
		}
	}

	var preSub *sqlcgen.Submission
	copiedPageCount := 0
	if !hasOverrideFiles {
		var err error
		preSub, err = s.selectPromoteSeedSubmission(r.Context(), b, req.SubmissionID, req.ExtractWithAi)
		if err != nil {
			return err
		}
		for i, f := range parseSourceAssets(preSub.SourceFiles) {
			ext := ""
			if dot := strings.LastIndex(f.Key, "."); dot >= 0 {
				ext = f.Key[dot:]
			}
			dstKey := fmt.Sprintf("originals/paper/%s/%d-%s%s", paperID, i, uuid.NewString(), ext)
			data, gErr := s.store.Get(r.Context(), f.Key, assets.MaxPDFSingleFileBytes)
			if errors.Is(gErr, storage.ErrNotFound) {
				return errConflict("所选答卷原卷文件缺失，请重新上传")
			}
			if gErr != nil {
				return gErr
			}
			writtenKeys = append(writtenKeys, dstKey)
			if pErr := s.store.Put(r.Context(), dstKey, data); pErr != nil {
				return pErr
			}
			f.Key = dstKey
			copiedSources = append(copiedSources, f)
		}
		firstPageKey := len(writtenKeys)
		for p := 1; p <= int(preSub.PageCount); p++ {
			page, err := s.lookupSubmissionPage(r.Context(), *preSub, p)
			if err != nil {
				return err
			}
			copied := false
			for _, res := range []string{"preview", "full"} {
				buf, err := page.ReadResolution(r.Context(), s.store, res, 16*1024*1024)
				if errors.Is(err, storage.ErrNotFound) {
					continue
				}
				if err != nil {
					return err
				}
				dstKey := assets.PageKey("paper", paperID, p, res)
				writtenKeys = append(writtenKeys, dstKey)
				if err := s.store.Put(r.Context(), dstKey, buf); err != nil {
					return err
				}
				copied = true
			}
			if !copied {
				if !req.ExtractWithAi {
					return errConflict(fmt.Sprintf("第 %d 页原卷页图缺失，请重新渲染或上传原卷", p))
				}
				// The extraction worker will render all pages from the originals.
				for _, key := range writtenKeys[firstPageKey:] {
					if err := s.store.Delete(r.Context(), key); err != nil {
						return err
					}
				}
				writtenKeys = writtenKeys[:firstPageKey]
				copiedPageCount = 0
				break
			}
			copiedPageCount = p
		}
	} else if !req.ExtractWithAi {
		if !req.FromDraft || req.SubmissionID != nil {
			var err error
			preSub, err = s.selectPromoteSeedSubmission(r.Context(), b, req.SubmissionID, false)
			if err != nil {
				return err
			}
		} else {
			preSub, _ = s.selectPromoteSeedSubmission(r.Context(), b, nil, false)
		}
	}

	if req.ExtractWithAi {
		out, retiredFigs, err := s.promoteExtractWithAiTx(r.Context(), b.ID, paperID, req, copiedSources, copiedPageCount, hasOverrideFiles)
		if err != nil {
			return err
		}
		committed = true
		s.cleanupRetiredAssets(context.Background(), retiredFigs, nil, nil, []string{b.OwnerID})
		s.bridge.WriteJSON(w, http.StatusCreated, out)
		return nil
	}

	seedSubID := ""
	if preSub != nil {
		seedSubID = preSub.ID
	}
	out, retiredFigs, retiredCorrs, err := s.promoteFastTx(r.Context(), b.ID, paperID, seedSubID, req, copiedSources, copiedPageCount)
	if err != nil {
		return err
	}
	committed = true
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
