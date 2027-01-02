package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

type createBatchMeta struct {
	assessmentMeta
	Title            string          `json:"title"`
	ClassID          *string         `json:"classId"`
	PaperID          *string         `json:"paperId"`
	ProviderID       *string         `json:"providerId"`
	ReferenceText    string          `json:"referenceText"`
	Instructions     string          `json:"instructions"`
	RequestID        *string         `json:"requestId"`
	PromptTemplateID json.RawMessage `json:"promptTemplateId"`
	HighRes          *bool           `json:"highRes"`
	SolveBeforeGrade *bool           `json:"solveBeforeGrade"`
	RecheckMode      *string         `json:"recheckMode"`
}

func (s *Service) handleCreateBatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	if s.store == nil {
		return errConflict("存储服务未配置")
	}

	bid := uuid.NewString()
	var meta createBatchMeta
	var refFiles []SourceAsset
	var reqFingerprint *string
	var uploadLimitConsumed bool
	var jsonUploads []uploadFileJSON

	if isMultipartRequest(r) {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		uploadLimitConsumed = true
		up, err := streamMultipartUpload(w, r, s.store, streamMultipartOpts{
			StoragePrefix: "originals/batch/" + bid,
			AllowedFields: map[string]bool{"referenceFiles": true},
			MinFiles:      0,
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
		if err := validateCreateBatchMeta(&meta); err != nil {
			s.removeStreamedFiles(up.Files)
			return err
		}
		for _, f := range up.Files {
			refFiles = append(refFiles, f.Asset)
		}
		if meta.RequestID != nil {
			fp := sha256JSON(map[string]any{"meta": meta, "referenceFiles": streamedFilesFingerprint(up.Files)})
			reqFingerprint = &fp
		}
	} else {
		var req createBatchJSONReq
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
			return err
		}
		meta = req.toMeta()
		if err := validateCreateBatchMeta(&meta); err != nil {
			return err
		}
		if len(req.ReferenceFiles) > assets.MaxUploadFiles {
			return errBadRequest("上传文件数量无效")
		}
		jsonUploads = req.ReferenceFiles
		if meta.RequestID != nil {
			fp := sha256JSON(map[string]any{"meta": meta, "referenceFiles": jsonUploadFilesFingerprint(jsonUploads)})
			reqFingerprint = &fp
		}
	}

	cleanupRefs := func() { s.removeAssets(context.Background(), refFiles) }

	// Fast-path idempotency check before persisting JSON uploads or locking.
	if meta.RequestID != nil {
		prev, err := s.q.GetBatchByOwnerAndRequestID(r.Context(), sqlcgen.GetBatchByOwnerAndRequestIDParams{
			OwnerID:   actor.ID,
			RequestID: meta.RequestID,
		})
		if err == nil {
			cleanupRefs()
			if derefStr(prev.RequestFingerprint) != derefStr(reqFingerprint) {
				return errConflict("此次提交内容已变更，请重新发起任务")
			}
			return s.writeAssessment(w, r, http.StatusOK, prev)
		}
		if !db.IsNotFound(err) {
			cleanupRefs()
			return err
		}
	}

	if !uploadLimitConsumed {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			cleanupRefs()
			return err
		}
	}
	if meta.ClassID != nil {
		cls, err := s.q.GetClassByID(r.Context(), *meta.ClassID)
		if err != nil {
			cleanupRefs()
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if cls.OwnerID != actor.ID {
			cleanupRefs()
			return errForbidden("没有权限")
		}
	}
	if meta.PaperID != nil {
		p, err := s.q.GetPaperByID(r.Context(), *meta.PaperID)
		if err != nil {
			cleanupRefs()
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if p.OwnerID != actor.ID {
			cleanupRefs()
			return errForbidden("没有权限")
		}
	}
	if meta.ProviderID != nil {
		ok, err := resolveProviderAvailable(r.Context(), s.q, actor.ID, *meta.ProviderID)
		if err != nil {
			cleanupRefs()
			return err
		}
		if !ok {
			cleanupRefs()
			return errBadRequest("不可用的模型接口")
		}
	}

	hasPrompt, promptVal, err := parseOptionalNullableID(meta.PromptTemplateID)
	if err != nil {
		cleanupRefs()
		return err
	}

	if len(jsonUploads) > 0 {
		persisted, _, err := decodeAndPersistJSONUploads(r.Context(), s.store, "originals/batch/"+bid, jsonUploads)
		if err != nil {
			cleanupRefs()
			return err
		}
		refFiles = persisted
	}
	if refFiles == nil {
		refFiles = []SourceAsset{}
	}

	saved, err := withTransientRetry(r.Context(), func() (sqlcgen.Batch, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Global topological lock order: prompt_templates -> papers -> classes -> users
		resolvedPrompt := promptVal
		if hasPrompt && promptVal != nil {
			if err := validateGradePromptTemplateTx(r.Context(), qtx, actor.ID, *promptVal); err != nil {
				return sqlcgen.Batch{}, err
			}
		} else if !hasPrompt {
			uPre, uErr := qtx.GetUserByID(r.Context(), actor.ID)
			if uErr == nil {
				defPrompt := extractDefaultGradePrompt(uPre.Prefs)
				if defPrompt != "" {
					if validateGradePromptTemplateTx(r.Context(), qtx, actor.ID, defPrompt) == nil {
						resolvedPrompt = &defPrompt
					}
				}
			}
		}
		if meta.PaperID != nil {
			lp, err := qtx.LockPaperByID(r.Context(), *meta.PaperID)
			if err != nil {
				if db.IsNotFound(err) {
					return sqlcgen.Batch{}, errNotFound("记录不存在")
				}
				return sqlcgen.Batch{}, err
			}
			if lp.OwnerID != actor.ID {
				return sqlcgen.Batch{}, errForbidden("没有权限")
			}
		}
		if meta.ClassID != nil {
			lc, err := qtx.LockClassByID(r.Context(), *meta.ClassID)
			if err != nil {
				if db.IsNotFound(err) {
					return sqlcgen.Batch{}, errNotFound("记录不存在")
				}
				return sqlcgen.Batch{}, err
			}
			if lc.OwnerID != actor.ID {
				return sqlcgen.Batch{}, errForbidden("没有权限")
			}
		}
		liveUser, err := qtx.LockUserByID(r.Context(), actor.ID)
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if meta.RequestID != nil {
			prev, pErr := qtx.GetBatchByOwnerAndRequestID(r.Context(), sqlcgen.GetBatchByOwnerAndRequestIDParams{
				OwnerID: actor.ID, RequestID: meta.RequestID,
			})
			if pErr == nil {
				if derefStr(prev.RequestFingerprint) != derefStr(reqFingerprint) {
					return sqlcgen.Batch{}, errConflict("此次提交内容已变更，请重新发起任务")
				}
				if err := tx.Commit(r.Context()); err != nil {
					return sqlcgen.Batch{}, err
				}
				return prev, nil
			}
			if !db.IsNotFound(pErr) {
				return sqlcgen.Batch{}, pErr
			}
		}

		defHR, defSBG, defRecheck := extractDefaultGradingPrefs(liveUser.Prefs)
		highRes := defHR
		if meta.HighRes != nil {
			highRes = *meta.HighRes
		}
		hasGroundTruth := meta.PaperID != nil || strings.TrimSpace(meta.ReferenceText) != "" || len(refFiles) > 0
		if meta.PaperID != nil && meta.SolveBeforeGrade == nil && strings.TrimSpace(meta.ReferenceText) == "" && len(refFiles) == 0 {
			missingTruth, mErr := hasMissingPaperTruthTx(r.Context(), tx, *meta.PaperID)
			if mErr != nil {
				return sqlcgen.Batch{}, mErr
			}
			if missingTruth {
				hasGroundTruth = false
			}
		}
		solveBefore := defSBG || !hasGroundTruth
		if meta.SolveBeforeGrade != nil {
			solveBefore = *meta.SolveBeforeGrade
		}
		recheckMode := defRecheck
		if meta.RecheckMode != nil {
			recheckMode = *meta.RecheckMode
		}

		created, err := qtx.InsertBatch(r.Context(), sqlcgen.InsertBatchParams{
			ID:                 bid,
			OwnerID:            actor.ID,
			Title:              meta.Title,
			ClassID:            meta.ClassID,
			PaperID:            meta.PaperID,
			ProviderID:         meta.ProviderID,
			ReferenceText:      meta.ReferenceText,
			ReferenceFiles:     mustJSON(refFiles),
			Instructions:       meta.Instructions,
			Published:          false,
			ShowAnswers:        false,
			AiSummary:          nil,
			PromptTemplateID:   resolvedPrompt,
			HighRes:            highRes,
			SolveBeforeGrade:   solveBefore,
			DraftStandard:      nil,
			RecheckMode:        recheckMode,
			RequestID:          meta.RequestID,
			RequestFingerprint: reqFingerprint,
			CreatedAt:          s.now(),
		})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := meta.assessmentMeta.withDefaults(created.CreatedAt).save(r.Context(), tx, bid); err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Batch{}, err
		}
		return created, nil
	})
	if err != nil {
		cleanupRefs()
		return err
	}
	if saved.ID != bid {
		cleanupRefs()
		return s.writeAssessment(w, r, http.StatusOK, saved)
	}
	return s.writeAssessment(w, r, http.StatusCreated, saved)
}

func validateCreateBatchMeta(m *createBatchMeta) error {
	m.Title = strings.TrimSpace(m.Title)
	if m.Title == "" || len([]rune(m.Title)) > 200 || !noNul(m.Title) {
		return errBadRequest("数据校验失败")
	}
	if !noNul(m.ReferenceText) || len([]rune(m.ReferenceText)) > 100000 || !noNul(m.Instructions) || len([]rune(m.Instructions)) > 100000 {
		return errBadRequest("数据校验失败")
	}
	for _, idPtr := range []*string{m.ClassID, m.PaperID, m.ProviderID} {
		if idPtr != nil && !validIDRe.MatchString(*idPtr) {
			return errBadRequest("数据校验失败")
		}
	}
	if m.RequestID != nil {
		if err := validateUUID(*m.RequestID); err != nil {
			return err
		}
	}
	if m.RecheckMode != nil && *m.RecheckMode != "off" && *m.RecheckMode != "smart" {
		return errBadRequest("数据校验失败")
	}
	return nil
}

func parseOptionalNullableID(raw json.RawMessage) (set bool, val *string, err error) {
	if len(raw) == 0 {
		return false, nil, nil
	}
	t := strings.TrimSpace(string(raw))
	if t == "null" {
		return true, nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil || !validIDRe.MatchString(s) {
		return false, nil, errBadRequest("数据校验失败")
	}
	return true, &s, nil
}

func extractDefaultGradePrompt(prefs []byte) string {
	var p struct {
		DefaultGradePromptID string `json:"defaultGradePromptId"`
	}
	if json.Unmarshal(prefs, &p) == nil && p.DefaultGradePromptID != "" {
		if prompts.IsBuiltinID(p.DefaultGradePromptID) || validIDRe.MatchString(p.DefaultGradePromptID) {
			return p.DefaultGradePromptID
		}
	}
	return ""
}

func extractDefaultGradingPrefs(prefs []byte) (highRes bool, solveBefore bool, recheckMode string) {
	recheckMode = "smart"
	var p struct {
		DefaultHighRes          bool   `json:"defaultHighRes"`
		DefaultSolveBeforeGrade bool   `json:"defaultSolveBeforeGrade"`
		DefaultRecheckMode      string `json:"defaultRecheckMode"`
	}
	if json.Unmarshal(prefs, &p) == nil {
		highRes = p.DefaultHighRes
		solveBefore = p.DefaultSolveBeforeGrade
		if p.DefaultRecheckMode == "off" {
			recheckMode = "off"
		}
	}
	return highRes, solveBefore, recheckMode
}

func (s *Service) removeStreamedFiles(files []streamedUploadFile) {
	if s.store == nil {
		return
	}
	for _, f := range files {
		_ = s.store.Delete(context.Background(), f.Asset.Key)
	}
}
