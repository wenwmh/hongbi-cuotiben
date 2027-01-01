package grading

import (
	"context"
	"net/http"
	"sort"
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
	var body struct {
		AllowDuplicates bool `json:"allowDuplicates"`
		Force           bool `json:"force"` // accepted by the previous contract
	}
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 4096, &body); err != nil {
		return err
	}
	allow := body.AllowDuplicates || r.URL.Query().Get("allowDuplicates") == "true"
	ctx := r.Context()
	limitTaken := false
	results, err := withTransientRetry(ctx, func() ([]queuedSubmission, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		q := s.q.WithTx(tx)
		liveBatch, err := q.LockBatchByID(ctx, b.ID)
		if err != nil {
			return nil, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return nil, err
		}
		isOnline, err := isBatchOnlineTx(ctx, tx, liveBatch.ID)
		if err != nil {
			return nil, err
		}
		if !isOnline && liveBatch.Published {
			return nil, errConflict("当前批次已发布成绩，请先撤回发布后再重跑答卷")
		}
		failed, err := q.ListSubmissionsByBatchIDAndStatus(ctx, sqlcgen.ListSubmissionsByBatchIDAndStatusParams{
			BatchID: b.ID, Status: "failed",
		})
		if err != nil {
			return nil, err
		}
		ids := make([]string, 0, len(failed))
		for _, sub := range failed {
			if isOnline {
				returned, rErr := isSubmissionReturnedTx(ctx, q, sub.ID)
				if rErr != nil {
					return nil, rErr
				}
				if returned {
					continue
				}
			}
			ids = append(ids, sub.ID)
		}
		if len(ids) == 0 {
			return nil, tx.Commit(ctx)
		}
		if err := checkDuplicateSubmissions(ctx, tx, b.ID, ids, allow); err != nil {
			return nil, err
		}
		if !limitTaken {
			if err := s.bridge.TakeAILimit(actor.ID); err != nil {
				return nil, err
			}
			limitTaken = true
		}
		sort.Strings(ids)
		var results []queuedSubmission
		for _, id := range ids {
			result, err := s.queueSubmissionTx(ctx, tx, liveBatch, id, runOptions{failedOnly: true, allowDuplicates: true})
			if err != nil {
				return nil, err
			}
			if result.sub != nil {
				results = append(results, result)
			}
		}
		return results, tx.Commit(ctx)
	})
	if err != nil {
		return err
	}
	for _, result := range results {
		s.cleanupQueuedSubmission(result)
	}
	queued := len(results)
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
	sub, batch, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	if sub.Status != "done" && sub.Status != "failed" {
		return errConflict("答卷正在处理中")
	}
	if err := s.checkRunAllowed(r.Context(), batch, sub.ID); err != nil {
		return err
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

	queued, err := s.queueSubmission(r.Context(), sub.BatchID, sub.ID, runOptions{
		actorID: actor.ID, allowDuplicates: r.URL.Query().Get("allowDuplicates") == "true",
		label: newLabel, sourceRevision: newSourceRev, files: newFiles, hashes: newHashes,
	})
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

type queuedSubmission struct {
	sub        *sqlcgen.Submission
	oldSources []SourceAsset
	oldExp     *string
	oldExpDet  *string
}

type runOptions struct {
	actorID               string
	failedOnly            bool
	allowDuplicates       bool
	label, sourceRevision *string
	files                 []SourceAsset
	hashes                []submissionAssetHashInput
}

func (s *Service) queueSubmission(ctx context.Context, batchID, subID string, opts runOptions) (*sqlcgen.Submission, error) {
	limitTaken := false
	out, err := withTransientRetry(ctx, func() (queuedSubmission, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return queuedSubmission{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		liveBatch, err := s.q.WithTx(tx).LockBatchByID(ctx, batchID)
		if err != nil {
			return queuedSubmission{}, err
		}
		result, err := s.queueSubmissionTx(ctx, tx, liveBatch, subID, opts)
		if err != nil {
			return queuedSubmission{}, err
		}
		if opts.actorID != "" && !limitTaken {
			if err := s.bridge.TakeAILimit(opts.actorID); err != nil {
				return queuedSubmission{}, err
			}
			limitTaken = true
		}
		return result, tx.Commit(ctx)
	})
	if err != nil {
		return nil, err
	}
	s.cleanupQueuedSubmission(out)
	return out.sub, nil
}

func (s *Service) cleanupQueuedSubmission(out queuedSubmission) {
	if out.sub != nil {
		bg := context.Background()
		s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
		s.removeAssets(bg, out.oldSources)
	}
}

func (s *Service) queueSubmissionTx(ctx context.Context, tx pgx.Tx, liveBatch sqlcgen.Batch, subID string, opts runOptions) (queuedSubmission, error) {
	qtx := s.q.WithTx(tx)

	isOnline, err := isBatchOnlineTx(ctx, tx, liveBatch.ID)
	if err != nil {
		return queuedSubmission{}, err
	}
	if !isOnline && liveBatch.Published {
		return queuedSubmission{}, errConflict("当前批次已发布成绩，请先撤回发布后再重跑答卷")
	}
	live, err := qtx.LockSubmissionByID(ctx, subID)
	if err != nil {
		if db.IsNotFound(err) {
			return queuedSubmission{}, errNotFound("记录不存在")
		}
		return queuedSubmission{}, err
	}
	if isOnline {
		returned, rErr := isSubmissionReturnedTx(ctx, qtx, live.ID)
		if rErr != nil {
			return queuedSubmission{}, rErr
		}
		if returned {
			if opts.failedOnly {
				return queuedSubmission{}, nil
			}
			return queuedSubmission{}, errConflict("该答卷已发还给学生，无法重新送批")
		}
	}
	if opts.failedOnly && live.Status != "failed" {
		return queuedSubmission{}, nil
	}
	if live.Status != "done" && live.Status != "failed" {
		return queuedSubmission{}, errConflict("答卷正在处理中")
	}
	if (len(opts.files) > 0 || opts.label != nil) && live.Status != "failed" {
		return queuedSubmission{}, errConflict("只能修改提交失败的答卷")
	}
	if len(opts.files) > 0 {
		cnt, err := qtx.CountQuestionResultsBySubmissionID(ctx, subID)
		if err != nil {
			return queuedSubmission{}, err
		}
		if live.PageCount != 0 || cnt > 0 {
			return queuedSubmission{}, errConflict("原答卷已生成批改数据，请另建任务以使用调整后的文件")
		}
	}
	hasRegr, err := qtx.HasRegradingResultsBySubmissionID(ctx, subID)
	if err != nil {
		return queuedSubmission{}, err
	}
	if hasRegr {
		return queuedSubmission{}, errConflict("请等待单题重批完成")
	}

	label := live.Label
	if opts.label != nil {
		label = *opts.label
	}
	srcFilesRaw := live.SourceFiles
	srcRev := live.SourceRevision
	var oldSources []SourceAsset
	if len(opts.files) > 0 {
		oldSources = parseSourceAssets(live.SourceFiles)
		srcFilesRaw = mustJSON(opts.files)
		if opts.sourceRevision != nil {
			srcRev = opts.sourceRevision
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
		return queuedSubmission{}, err
	}
	if len(opts.files) > 0 {
		if err := replaceSubmissionAssetHashesTx(ctx, qtx, live.BatchID, live.ID, opts.hashes, at); err != nil {
			return queuedSubmission{}, err
		}
	}
	if err := checkDuplicateSubmissions(ctx, tx, live.BatchID, []string{subID}, opts.allowDuplicates); err != nil {
		return queuedSubmission{}, err
	}
	if err := s.enqueueGradeSubmissionTx(ctx, tx, updated); err != nil {
		return queuedSubmission{}, err
	}
	if err := publishSubmissionEventTx(ctx, tx, updated); err != nil {
		return queuedSubmission{}, err
	}
	return queuedSubmission{
		sub:        &updated,
		oldSources: oldSources,
		oldExp:     live.ExportKey,
		oldExpDet:  live.ExportDetailedKey,
	}, nil
}
