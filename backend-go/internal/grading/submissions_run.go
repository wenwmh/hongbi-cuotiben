package grading

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type retrySubmissionMeta struct {
	Label              *string `json:"label"`
	SourceRevision     *string `json:"sourceRevision"`
	PageOrderConfirmed *bool   `json:"pageOrderConfirmed"`
}

func (s *Service) handleRunBatchFailed(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	failedSubs, err := s.q.ListSubmissionsByBatchIDAndStatus(r.Context(), sqlcgen.ListSubmissionsByBatchIDAndStatusParams{
		BatchID: b.ID, Status: "failed",
	})
	if err != nil {
		return err
	}
	queued := 0
	for _, sub := range failedSubs {
		requeued, err := s.queueSubmission(r.Context(), sub.ID, true, nil, nil, nil, nil)
		if err != nil {
			return err
		}
		if requeued != nil {
			queued++
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, map[string]int{"queued": queued})
	return nil
}

func (s *Service) handleRunSubmission(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sub, _, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	if sub.Status != "done" && sub.Status != "failed" {
		return errConflict("答卷正在处理中")
	}

	var newLabel, newSourceRev *string
	var newFiles []SourceAsset
	var newHashes []submissionAssetHashInput
	if isMultipartRequest(r) {
		if sub.Status != "failed" {
			return errConflict("只能修改提交失败的答卷")
		}
		cnt, _ := s.q.CountQuestionResultsBySubmissionID(r.Context(), sub.ID)
		if sub.PageCount != 0 || cnt > 0 {
			return errConflict("原答卷已生成批改数据，请另建任务以使用调整后的文件")
		}
		if err := s.bridge.CheckAILimit(actor.ID); err != nil {
			return err
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		up, err := streamMultipartUpload(w, r, s.store, streamMultipartOpts{
			StoragePrefix: "originals/submission/" + sub.ID,
			AllowedFields: map[string]bool{"files": true},
			MinFiles:      0,
			MaxFiles:      assets.MaxUploadFiles,
			MaxTotalBytes: assets.MaxTotalUploadBytes,
		})
		if err != nil {
			return err
		}
		var meta retrySubmissionMeta
		if raw := strings.TrimSpace(up.Fields["metadata"]); raw != "" {
			if err := decodeStrictBytes([]byte(raw), &meta); err != nil {
				s.removeStreamedFiles(up.Files)
				return err
			}
		}
		if err := validateRetryMeta(&meta); err != nil {
			s.removeStreamedFiles(up.Files)
			return err
		}
		newLabel, newSourceRev = meta.Label, meta.SourceRevision
		for _, f := range up.Files {
			asset := f.Asset
			asset.OrderConfirmed = meta.PageOrderConfirmed != nil && *meta.PageOrderConfirmed
			newFiles = append(newFiles, asset)
		}
		newHashes = streamedUploadHashes(up.Files)
	} else {
		var req retrySubmissionJSONReq
		if err := s.bridge.DecodeOptionalStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
			return err
		}
		meta := req.toMeta()
		if err := validateRetryMeta(&meta); err != nil {
			return err
		}
		newLabel, newSourceRev = meta.Label, meta.SourceRevision
		if len(req.Files) > 0 {
			if sub.Status != "failed" {
				return errConflict("只能修改提交失败的答卷")
			}
			cnt, _ := s.q.CountQuestionResultsBySubmissionID(r.Context(), sub.ID)
			if sub.PageCount != 0 || cnt > 0 {
				return errConflict("原答卷已生成批改数据，请另建任务以使用调整后的文件")
			}
			if len(req.Files) > assets.MaxUploadFiles {
				return errBadRequest("上传文件数量无效")
			}
			if err := s.bridge.CheckAILimit(actor.ID); err != nil {
				return err
			}
			if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
				return err
			}
			persisted, fingerprints, err := decodeAndPersistJSONUploads(r.Context(), s.store, "originals/submission/"+sub.ID, req.Files)
			if err != nil {
				return err
			}
			orderConfirmed := meta.PageOrderConfirmed != nil && *meta.PageOrderConfirmed
			for i := range persisted {
				persisted[i].OrderConfirmed = orderConfirmed
			}
			newFiles = persisted
			newHashes = persistedUploadHashes(persisted, fingerprints)
		}
	}

	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		s.removeAssets(context.Background(), newFiles)
		return err
	}
	queued, err := s.queueSubmission(r.Context(), sub.ID, false, newLabel, newSourceRev, newFiles, newHashes)
	if err != nil {
		s.removeAssets(context.Background(), newFiles)
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, toSubmissionView(*queued))
	return nil
}

func validateRetryMeta(m *retrySubmissionMeta) error {
	if m.Label != nil {
		tr := strings.TrimSpace(*m.Label)
		if tr == "" || len([]rune(tr)) > 200 || !noNul(tr) {
			return errBadRequest("数据校验失败")
		}
		m.Label = &tr
	}
	if m.SourceRevision != nil {
		return validateUUID(*m.SourceRevision)
	}
	return nil
}

func (s *Service) queueSubmission(
	ctx context.Context,
	subID string,
	failedOnly bool,
	newLabel, newSourceRev *string,
	newFiles []SourceAsset,
	newHashes []submissionAssetHashInput,
) (*sqlcgen.Submission, error) {
	type qRes struct {
		sub        *sqlcgen.Submission
		oldSources []SourceAsset
		oldExp     *string
		oldExpDet  *string
	}
	out, err := withTransientRetry(ctx, func() (qRes, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return qRes{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		live, err := qtx.LockSubmissionByID(ctx, subID)
		if err != nil {
			if db.IsNotFound(err) {
				return qRes{}, errNotFound("记录不存在")
			}
			return qRes{}, err
		}
		if failedOnly && live.Status != "failed" {
			return qRes{}, tx.Commit(ctx)
		}
		if live.Status != "done" && live.Status != "failed" {
			return qRes{}, errConflict("答卷正在处理中")
		}
		if (len(newFiles) > 0 || newLabel != nil) && live.Status != "failed" {
			return qRes{}, errConflict("只能修改提交失败的答卷")
		}
		if len(newFiles) > 0 {
			cnt, _ := qtx.CountQuestionResultsBySubmissionID(ctx, subID)
			if live.PageCount != 0 || cnt > 0 {
				return qRes{}, errConflict("原答卷已生成批改数据，请另建任务以使用调整后的文件")
			}
		}
		hasRegr, err := qtx.HasRegradingResultsBySubmissionID(ctx, subID)
		if err != nil {
			return qRes{}, err
		}
		if hasRegr {
			return qRes{}, errConflict("请等待单题重批完成")
		}

		label := live.Label
		if newLabel != nil {
			label = *newLabel
		}
		srcFilesRaw := live.SourceFiles
		srcRev := live.SourceRevision
		var oldSources []SourceAsset
		if len(newFiles) > 0 {
			oldSources = parseSourceAssets(live.SourceFiles)
			srcFilesRaw = mustJSON(newFiles)
			if newSourceRev != nil {
				srcRev = newSourceRev
			} else {
				rev := uuid.NewString()
				srcRev = &rev
			}
		}
		runID := uuid.NewString()
		at := s.now()
		updated, err := qtx.UpdateSubmissionForRun(ctx, sqlcgen.UpdateSubmissionForRunParams{
			ID:             live.ID,
			Label:          label,
			SourceFiles:    srcFilesRaw,
			SourceRevision: srcRev,
			GradingRunID:   &runID,
			UpdatedAt:      at,
		})
		if err != nil {
			return qRes{}, err
		}
		if len(newFiles) > 0 {
			if err := replaceSubmissionAssetHashesTx(ctx, qtx, live.BatchID, live.ID, newHashes, at); err != nil {
				return qRes{}, err
			}
		}
		if err := s.enqueueGradeSubmissionTx(ctx, tx, updated); err != nil {
			return qRes{}, err
		}
		if err := publishSubmissionEventTx(ctx, tx, updated); err != nil {
			return qRes{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return qRes{}, err
		}
		return qRes{
			sub:        &updated,
			oldSources: oldSources,
			oldExp:     live.ExportKey,
			oldExpDet:  live.ExportDetailedKey,
		}, nil
	})
	if err != nil {
		return nil, err
	}
	if out.sub != nil {
		bg := context.Background()
		s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
		s.removeAssets(bg, out.oldSources)
	}
	return out.sub, nil
}
