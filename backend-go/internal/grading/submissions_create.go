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

type createSubmissionMeta struct {
	Label              string  `json:"label"`
	StudentID          *string `json:"studentId"`
	RequestID          *string `json:"requestId"`
	PageOrderConfirmed *bool   `json:"pageOrderConfirmed"`
}

func (m createSubmissionMeta) fingerprintView() any {
	return struct {
		Label     string  `json:"label"`
		StudentID *string `json:"studentId"`
		RequestID *string `json:"requestId"`
	}{
		Label: m.Label, StudentID: m.StudentID, RequestID: m.RequestID,
	}
}

func (s *Service) handleCreateSubmission(w http.ResponseWriter, r *http.Request) error {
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

	allowDuplicates := r.URL.Query().Get("allowDuplicates") == "true"
	sid := uuid.NewString()
	var meta createSubmissionMeta
	var subFiles []SourceAsset
	var reqFingerprint *string
	var uploadLimitConsumed bool
	var fileCount int
	var jsonUploads []uploadFileJSON
	var assetHashes []submissionAssetHashInput

	if isMultipartRequest(r) {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		uploadLimitConsumed = true
		up, err := streamMultipartUpload(w, r, s.store, streamMultipartOpts{
			StoragePrefix: "originals/submission/" + sid,
			AllowedFields: map[string]bool{"files": true},
			MinFiles:      1,
			MaxFiles:      assets.MaxUploadFiles,
			MaxTotalBytes: assets.MaxTotalUploadBytes,
		})
		if err != nil {
			return err
		}
		rawMeta := strings.TrimSpace(up.Fields["metadata"])
		if rawMeta == "" {
			s.removeStreamedFiles(up.Files)
			return errBadRequest("表单元数据 JSON 格式无效")
		}
		if err := decodeStrictBytes([]byte(rawMeta), &meta); err != nil {
			s.removeStreamedFiles(up.Files)
			return err
		}
		if err := validateCreateSubMeta(&meta); err != nil {
			s.removeStreamedFiles(up.Files)
			return err
		}
		for _, f := range up.Files {
			asset := f.Asset
			asset.OrderConfirmed = meta.PageOrderConfirmed != nil && *meta.PageOrderConfirmed
			subFiles = append(subFiles, asset)
		}
		assetHashes = streamedUploadHashes(up.Files)
		fileCount = len(subFiles)
		if meta.RequestID != nil {
			fp := sha256JSON(map[string]any{"meta": meta.fingerprintView(), "files": streamedFilesFingerprint(up.Files)})
			reqFingerprint = &fp
		}
	} else {
		var req createSubmissionJSONReq
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
			return err
		}
		meta = req.toMeta()
		if err := validateCreateSubMeta(&meta); err != nil {
			return err
		}
		if len(req.Files) == 0 || len(req.Files) > assets.MaxUploadFiles {
			return errBadRequest("上传文件数量无效")
		}
		jsonUploads = req.Files
		fileCount = len(jsonUploads)
		if meta.RequestID != nil {
			fp := sha256JSON(map[string]any{"meta": meta.fingerprintView(), "files": jsonUploadFilesFingerprint(jsonUploads)})
			reqFingerprint = &fp
		}
	}

	cleanupFiles := func() { s.removeAssets(context.Background(), subFiles) }

	// Fast-path idempotency check
	if meta.RequestID != nil {
		prev, err := s.q.GetSubmissionByBatchAndRequestID(r.Context(), sqlcgen.GetSubmissionByBatchAndRequestIDParams{
			BatchID: b.ID, RequestID: meta.RequestID,
		})
		if err == nil {
			cleanupFiles()
			if derefStr(prev.RequestFingerprint) != derefStr(reqFingerprint) {
				return errConflict("此次提交内容已变更，请重新发起上传")
			}
			replayed, err := s.replayExistingSubmission(r.Context(), prev, allowDuplicates)
			if err != nil {
				return err
			}
			s.bridge.WriteJSON(w, http.StatusOK, toSubmissionView(replayed))
			return nil
		}
		if !db.IsNotFound(err) {
			cleanupFiles()
			return err
		}
	}

	asgnsFast, err := s.q.ListAssignmentsByBatchID(r.Context(), b.ID)
	if err != nil {
		cleanupFiles()
		return err
	}
	if len(asgnsFast) == 0 && b.Published {
		cleanupFiles()
		return errConflict("当前批次已发布成绩，请先撤回成绩发布后再补传答卷")
	}
	if len(asgnsFast) > 0 {
		if asgnsFast[0].Status == "closed" {
			cleanupFiles()
			return errConflict("该在线作业已关闭，无法补传答卷")
		}
		if meta.StudentID == nil || strings.TrimSpace(*meta.StudentID) == "" {
			cleanupFiles()
			return errConflict("在线作业代传答卷必须指定归属学生")
		}
	}
	if !uploadLimitConsumed {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			cleanupFiles()
			return err
		}
	}
	if meta.StudentID != nil {
		if b.ClassID == nil {
			cleanupFiles()
			return errForbidden("没有权限")
		}
		hasMem, err := s.q.HasMembership(r.Context(), sqlcgen.HasMembershipParams{
			ClassID: *b.ClassID, StudentID: *meta.StudentID,
		})
		if err != nil || !hasMem {
			cleanupFiles()
			return errForbidden("没有权限")
		}
		stu, err := s.q.GetUserByID(r.Context(), *meta.StudentID)
		if err != nil || stu.Role != "student" {
			cleanupFiles()
			return errForbidden("没有权限")
		}
	}
	if meta.StudentID != nil && len(asgnsFast) > 0 {
		if fileCount > 20 {
			cleanupFiles()
			return errConflict("在线作业单份答卷最多上传 20 个文件")
		}
		if _, aErr := s.q.GetAssignmentSubmissionByAssignmentAndStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByAssignmentAndStudentParams{
			AssignmentID: asgnsFast[0].ID, StudentID: *meta.StudentID,
		}); aErr == nil {
			cleanupFiles()
			return errConflict("该学生已提交在线作业，请直接在作业名册中送批或查看")
		}
	}

	if len(jsonUploads) > 0 {
		persisted, fingerprints, err := decodeAndPersistJSONUploads(r.Context(), s.store, "originals/submission/"+sid, jsonUploads)
		if err != nil {
			cleanupFiles()
			return err
		}
		orderConfirmed := meta.PageOrderConfirmed != nil && *meta.PageOrderConfirmed
		for i := range persisted {
			persisted[i].OrderConfirmed = orderConfirmed
		}
		subFiles = persisted
		assetHashes = persistedUploadHashes(persisted, fingerprints)
	}

	saved, err := withTransientRetry(r.Context(), func() (sqlcgen.Submission, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> assignments -> submissions
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return sqlcgen.Submission{}, errNotFound("记录不存在")
			}
			return sqlcgen.Submission{}, err
		}
		if meta.RequestID != nil {
			prev, pErr := qtx.GetSubmissionByBatchAndRequestID(r.Context(), sqlcgen.GetSubmissionByBatchAndRequestIDParams{
				BatchID: b.ID, RequestID: meta.RequestID,
			})
			if pErr == nil {
				if derefStr(prev.RequestFingerprint) != derefStr(reqFingerprint) {
					return sqlcgen.Submission{}, errConflict("此次提交内容已变更，请重新发起上传")
				}
				return prev, tx.Commit(r.Context())
			}
			if !db.IsNotFound(pErr) {
				return sqlcgen.Submission{}, pErr
			}
		}

		if err := checkOwner(actor, live.OwnerID); err != nil {
			return sqlcgen.Submission{}, err
		}
		lockedAsgns, err := qtx.LockAssignmentsByBatchID(r.Context(), b.ID)
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		if len(lockedAsgns) == 0 && live.Published {
			return sqlcgen.Submission{}, errConflict("当前批次已发布成绩，请先撤回成绩发布后再补传答卷")
		}
		if len(lockedAsgns) > 0 {
			if lockedAsgns[0].Status == "closed" {
				return sqlcgen.Submission{}, errConflict("该在线作业已关闭，无法补传答卷")
			}
			if meta.StudentID == nil || strings.TrimSpace(*meta.StudentID) == "" {
				return sqlcgen.Submission{}, errConflict("在线作业代传答卷必须指定归属学生")
			}
		}
		if meta.StudentID != nil {
			if derefStr(b.ClassID) != derefStr(live.ClassID) {
				return sqlcgen.Submission{}, errConflict("批次所属班级已变更，请刷新后重新选人")
			}
			if err := validateClaimStudent(r.Context(), tx, live, *meta.StudentID, sid); err != nil {
				return sqlcgen.Submission{}, err
			}
		}
		var linkedAsgn *sqlcgen.Assignment
		if len(lockedAsgns) > 0 && meta.StudentID != nil {
			linkedAsgn = &lockedAsgns[0]
			if len(subFiles) > 20 {
				return sqlcgen.Submission{}, errConflict("在线作业单份答卷最多上传 20 个文件")
			}
			if _, aErr := qtx.GetAssignmentSubmissionByAssignmentAndStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByAssignmentAndStudentParams{
				AssignmentID: linkedAsgn.ID, StudentID: *meta.StudentID,
			}); aErr == nil {
				return sqlcgen.Submission{}, errConflict("该学生已提交在线作业，请直接在作业名册中送批或查看")
			}
		}

		at := s.now()
		runID := uuid.NewString()
		created, err := qtx.InsertSubmission(r.Context(), sqlcgen.InsertSubmissionParams{
			ID: sid, BatchID: b.ID, StudentID: meta.StudentID, Label: meta.Label,
			SourceFiles: mustJSON(subFiles), PageCount: 0, Status: "queued",
			ProgressText: "", NeedsReviewCount: 0, RequestID: meta.RequestID,
			RequestFingerprint: reqFingerprint, GradingRunID: &runID,
			CreatedAt: at, UpdatedAt: at,
		})
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		if err := replaceSubmissionAssetHashesTx(r.Context(), qtx, b.ID, sid, assetHashes, at); err != nil {
			return sqlcgen.Submission{}, err
		}
		if err := checkDuplicateSubmissions(r.Context(), tx, b.ID, []string{sid}, allowDuplicates); err != nil {
			return sqlcgen.Submission{}, err
		}
		if linkedAsgn != nil && meta.StudentID != nil {
			if _, err := qtx.InsertAssignmentSubmission(r.Context(), sqlcgen.InsertAssignmentSubmissionParams{
				ID: uuid.NewString(), AssignmentID: linkedAsgn.ID, StudentID: *meta.StudentID,
				SubmissionID: &sid, Files: mustJSON(subFiles), Note: "教师代传纸质答卷",
				Revision: 1, State: "grading", TeacherNote: "", SubmittedAt: at, UpdatedAt: at,
			}); err != nil {
				return sqlcgen.Submission{}, err
			}
		}
		if err := s.enqueueGradeSubmissionTx(r.Context(), tx, created); err != nil {
			return sqlcgen.Submission{}, err
		}
		if err := publishSubmissionEventTx(r.Context(), tx, created); err != nil {
			return sqlcgen.Submission{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Submission{}, err
		}
		return created, nil
	})
	if err != nil {
		cleanupFiles()
		return err
	}
	if saved.ID != sid {
		cleanupFiles()
		replayed, err := s.replayExistingSubmission(r.Context(), saved, allowDuplicates)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusOK, toSubmissionView(replayed))
		return nil
	}
	s.bridge.WriteJSON(w, http.StatusCreated, toSubmissionView(saved))
	return nil
}

func validateCreateSubMeta(m *createSubmissionMeta) error {
	m.Label = strings.TrimSpace(m.Label)
	if m.Label == "" || len([]rune(m.Label)) > 200 || !noNul(m.Label) {
		return errBadRequest("数据校验失败")
	}
	if m.StudentID != nil && !validIDRe.MatchString(*m.StudentID) {
		return errBadRequest("数据校验失败")
	}
	if m.RequestID != nil {
		return validateUUID(*m.RequestID)
	}
	return nil
}

func (s *Service) replayExistingSubmission(ctx context.Context, existing sqlcgen.Submission, allowDuplicates bool) (sqlcgen.Submission, error) {
	if existing.Status == "queued" {
		replayed, err := withTransientRetry(ctx, func() (sqlcgen.Submission, error) {
			tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
			if err != nil {
				return sqlcgen.Submission{}, err
			}
			defer func() { _ = tx.Rollback(ctx) }()
			qtx := s.q.WithTx(tx)
			if _, err := qtx.LockBatchByID(ctx, existing.BatchID); err != nil {
				return sqlcgen.Submission{}, err
			}
			live, err := qtx.LockSubmissionByID(ctx, existing.ID)
			if err != nil {
				if db.IsNotFound(err) {
					return existing, nil
				}
				return sqlcgen.Submission{}, err
			}
			if live.Status == "queued" {
				var hasActiveJob bool
				if qErr := tx.QueryRow(
					ctx,
					`SELECT EXISTS (
						SELECT 1 FROM river_job
						WHERE kind = 'grade_submission'
						  AND state IN ('available', 'pending', 'running', 'retryable', 'scheduled')
						  AND args->>'submissionId' = $1
					)`,
					live.ID,
				).Scan(&hasActiveJob); qErr != nil {
					return sqlcgen.Submission{}, qErr
				}
				if !hasActiveJob {
					if err := checkDuplicateSubmissions(ctx, tx, live.BatchID, []string{live.ID}, allowDuplicates); err != nil {
						return sqlcgen.Submission{}, err
					}
					if err := s.enqueueGradeSubmissionTx(ctx, tx, live); err != nil {
						return sqlcgen.Submission{}, err
					}
				}
			}
			if err := tx.Commit(ctx); err != nil {
				return sqlcgen.Submission{}, err
			}
			return live, nil
		})
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		return replayed, nil
	}
	if existing.Status == "failed" && existing.PageCount == 0 {
		cnt, _ := s.q.CountQuestionResultsBySubmissionID(ctx, existing.ID)
		if cnt == 0 {
			requeued, err := s.queueSubmission(ctx, existing.BatchID, existing.ID, runOptions{failedOnly: true, allowDuplicates: allowDuplicates})
			if err != nil {
				return sqlcgen.Submission{}, err
			}
			if requeued != nil {
				return *requeued, nil
			}
		}
	}
	return existing, nil
}
