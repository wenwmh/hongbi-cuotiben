package classroom

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

type createAssignmentPayload struct {
	AssessmentDate        *string         `json:"assessmentDate"`
	AssessmentSource      *string         `json:"assessmentSource"`
	ClassID               optString       `json:"classId"`
	Title                 optString       `json:"title"`
	Description           optString       `json:"description"`
	Attachments           optUploadFiles  `json:"attachments"`
	DueAt                 json.RawMessage `json:"dueAt"`
	AllowLate             optBool         `json:"allowLate"`
	AllowResubmit         optBool         `json:"allowResubmit"`
	PaperID               json.RawMessage `json:"paperId"`
	ProviderID            json.RawMessage `json:"providerId"`
	PromptTemplateID      json.RawMessage `json:"promptTemplateId"`
	HighRes               optBool         `json:"highRes"`
	SolveBeforeGrade      optBool         `json:"solveBeforeGrade"`
	RecheckMode           optString       `json:"recheckMode"`
	ReferenceText         optString       `json:"referenceText"`
	Instructions          optString       `json:"instructions"`
	IncludePaperQuestions optBool         `json:"includePaperQuestions"`
	ShowAnswers           optBool         `json:"showAnswers"`
}

type validatedAssignmentMeta struct {
	AssessmentDate        *string
	AssessmentSource      *string
	ClassID               string
	Title                 string
	Description           string
	DueAt                 *time.Time
	AllowLate             bool
	AllowResubmit         bool
	PaperID               *string
	ProviderID            *string
	HasPromptTemplate     bool
	PromptTemplateID      *string
	HighRes               *bool
	SolveBeforeGrade      *bool
	RecheckMode           *string
	ReferenceText         string
	Instructions          string
	IncludePaperQuestions bool
	ShowAnswers           bool
}

type userGradePrefs struct {
	DefaultGradePromptID    *string `json:"defaultGradePromptId"`
	DefaultHighRes          *bool   `json:"defaultHighRes"`
	DefaultSolveBeforeGrade *bool   `json:"defaultSolveBeforeGrade"`
	DefaultRecheckMode      *string `json:"defaultRecheckMode"`
}

func parseUserGradePrefs(raw []byte) userGradePrefs {
	var p userGradePrefs
	_ = json.Unmarshal(raw, &p)
	return p
}

func (s *Service) handleCreateAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	assignmentID := uuid.NewString()
	batchID := uuid.NewString()
	attachPrefix := "assignments/" + assignmentID + "/attachments"

	var meta validatedAssignmentMeta
	var savedAttachments []SourceAsset
	var rawAttachments []uploadFileJSON
	uploadConsumed := false

	if isMultipartRequest(r) {
		release, aErr := s.acquireUploadSlot(r.Context(), actor.ID)
		if aErr != nil {
			return aErr
		}
		defer release()
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		uploadConsumed = true
		upRes, mErr := streamClassroomMultipart(w, r, s.store, multipartUploadOpts{
			StoragePrefix:     attachPrefix,
			FileField:         "attachments",
			AllowedFormFields: map[string]bool{"metadata": true},
			MinFiles:          0,
			MaxFiles:          maxClassroomFiles,
			IdleTimeout:       s.currentMultipartIdleTimeout(),
		})
		if mErr != nil {
			return mErr
		}
		savedAttachments = upRes.Files
		var p createAssignmentPayload
		rawMeta, ok := upRes.Fields["metadata"]
		if !ok {
			deleteAssetsBestEffort(s.store, savedAttachments)
			return errBadRequest("缺少 metadata 字段")
		}
		if err := decodeStrictJSONBytes([]byte(rawMeta), &p); err != nil || p.Attachments.Set {
			deleteAssetsBestEffort(s.store, savedAttachments)
			return errBadRequest("数据校验失败")
		}
		meta, err = validateCreateAssignmentPayload(p)
		if err != nil {
			deleteAssetsBestEffort(s.store, savedAttachments)
			return err
		}
	} else {
		var p createAssignmentPayload
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &p); err != nil {
			return err
		}
		if len(p.Attachments.Value) > maxClassroomFiles {
			return errBadRequest("数据校验失败")
		}
		meta, err = validateCreateAssignmentPayload(p)
		if err != nil {
			return err
		}
		rawAttachments = p.Attachments.Value
	}

	cleanup := func() { deleteAssetsBestEffort(s.store, savedAttachments) }

	cls, err := s.q.GetClassByID(r.Context(), meta.ClassID)
	if err != nil {
		cleanup()
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		cleanup()
		return err
	}
	ownerID := cls.OwnerID
	if meta.PaperID != nil {
		paper, pErr := s.q.GetPaperByID(r.Context(), *meta.PaperID)
		if pErr != nil {
			cleanup()
			if db.IsNotFound(pErr) {
				return errNotFound("记录不存在")
			}
			return pErr
		}
		if paper.OwnerID != ownerID {
			cleanup()
			return errForbidden("没有权限")
		}
	}
	if meta.ProviderID != nil {
		prov, pErr := s.q.GetActiveProviderByID(r.Context(), *meta.ProviderID)
		if pErr != nil {
			cleanup()
			if db.IsNotFound(pErr) {
				return errBadRequest("不可用的模型接口")
			}
			return pErr
		}
		if prov.OwnerDisabled || (prov.OwnerID != ownerID && !prov.Shared) {
			cleanup()
			return errBadRequest("不可用的模型接口")
		}
	}
	if meta.HasPromptTemplate && meta.PromptTemplateID != nil {
		if err := validateGradePromptID(r.Context(), s.q, ownerID, *meta.PromptTemplateID, false); err != nil {
			cleanup()
			return err
		}
	}
	if len(rawAttachments) > 0 {
		if !uploadConsumed {
			if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
				return err
			}
		}
		savedAttachments, err = persistBase64Uploads(r.Context(), s.store, attachPrefix, rawAttachments, 0, maxClassroomFiles)
		if err != nil {
			return err
		}
	}
	if savedAttachments == nil {
		savedAttachments = []SourceAsset{}
	}

	created, err := withTxRetry(r.Context(), func() (sqlcgen.Assignment, error) {
		return s.createAssignmentInTx(r.Context(), actor, ownerID, assignmentID, batchID, meta, savedAttachments)
	})
	if err != nil {
		cleanup()
		return err
	}
	detail, err := s.buildAssignmentDetail(r.Context(), created)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, detail)
	return nil
}

func (s *Service) createAssignmentInTx(
	ctx context.Context,
	actor Actor,
	ownerID, assignmentID, batchID string,
	meta validatedAssignmentMeta,
	attachments []SourceAsset,
) (sqlcgen.Assignment, error) {
	actorPrefs := parseUserGradePrefs(actor.Prefs)
	candPrompt := ""
	if !meta.HasPromptTemplate && actorPrefs.DefaultGradePromptID != nil {
		candPrompt = *actorPrefs.DefaultGradePromptID
	}

	for attempt := 0; attempt < 3; attempt++ {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Assignment{}, err
		}
		qtx := s.q.WithTx(tx)

		// Global lock order: prompt_templates(1) -> papers(3) -> classes(5) -> users(12)
		var lockedCand *sqlcgen.LockPromptTemplateByIDRow
		if meta.HasPromptTemplate && meta.PromptTemplateID != nil {
			if err := validateGradePromptID(ctx, qtx, ownerID, *meta.PromptTemplateID, true); err != nil {
				_ = tx.Rollback(ctx)
				return sqlcgen.Assignment{}, err
			}
		} else if candPrompt != "" && !prompts.IsBuiltinID(candPrompt) {
			lt, lErr := qtx.LockPromptTemplateByID(ctx, candPrompt)
			if lErr != nil && !db.IsNotFound(lErr) {
				_ = tx.Rollback(ctx)
				return sqlcgen.Assignment{}, lErr
			}
			if lErr == nil {
				lockedCand = &lt
			}
		}
		var snapshot []byte
		var figureKeys []string
		if meta.PaperID != nil {
			lp, pErr := qtx.LockPaperByID(ctx, *meta.PaperID)
			if pErr != nil {
				_ = tx.Rollback(ctx)
				if db.IsNotFound(pErr) {
					return sqlcgen.Assignment{}, errNotFound("记录不存在")
				}
				return sqlcgen.Assignment{}, pErr
			}
			if lp.OwnerID != ownerID {
				_ = tx.Rollback(ctx)
				return sqlcgen.Assignment{}, errForbidden("没有权限")
			}
			if meta.IncludePaperQuestions {
				snapshot, figureKeys, err = buildQuestionSnapshot(ctx, qtx, *meta.PaperID, ownerID)
				if err != nil {
					_ = tx.Rollback(ctx)
					return sqlcgen.Assignment{}, err
				}
			}
		}
		lc, cErr := qtx.LockClassByID(ctx, meta.ClassID)
		if cErr != nil {
			_ = tx.Rollback(ctx)
			if db.IsNotFound(cErr) {
				return sqlcgen.Assignment{}, errNotFound("记录不存在")
			}
			return sqlcgen.Assignment{}, cErr
		}
		if lc.OwnerID != ownerID {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, errForbidden("没有权限")
		}
		liveUser, uErr := qtx.LockUserByID(ctx, ownerID)
		if uErr != nil {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, uErr
		}
		livePrefs := parseUserGradePrefs(liveUser.Prefs)

		var resolvedPrompt *string
		if meta.HasPromptTemplate {
			resolvedPrompt = meta.PromptTemplateID
		} else if livePrefs.DefaultGradePromptID != nil && *livePrefs.DefaultGradePromptID != "" {
			lp := *livePrefs.DefaultGradePromptID
			if tpl, ok := prompts.GetBuiltinTemplate(lp); ok && tpl.Scope == prompts.ScopeGrade {
				idCopy := tpl.ID
				resolvedPrompt = &idCopy
			} else if lp == candPrompt {
				if lockedCand != nil && lockedCand.OwnerID == ownerID && lockedCand.Scope == prompts.ScopeGrade {
					idCopy := lockedCand.ID
					resolvedPrompt = &idCopy
				}
			} else if attempt < 2 {
				candPrompt = lp
				_ = tx.Rollback(ctx)
				continue
			}
		}

		var fbHighRes, fbSolve *bool
		var fbRecheck *string
		if ownerID == actor.ID {
			fbHighRes = actorPrefs.DefaultHighRes
			fbSolve = actorPrefs.DefaultSolveBeforeGrade
			fbRecheck = actorPrefs.DefaultRecheckMode
		}
		hasGroundTruth := meta.PaperID != nil || strings.TrimSpace(meta.ReferenceText) != ""
		highRes := resolveBoolPref(meta.HighRes, livePrefs.DefaultHighRes, fbHighRes)
		defSolve := resolveBoolPref(nil, livePrefs.DefaultSolveBeforeGrade, fbSolve) || !hasGroundTruth
		solveBefore := defSolve
		if meta.SolveBeforeGrade != nil {
			solveBefore = *meta.SolveBeforeGrade
		} else if !solveBefore && meta.PaperID != nil && strings.TrimSpace(meta.ReferenceText) == "" {
			var missingTruth bool
			if qErr := tx.QueryRow(ctx, `
				SELECT EXISTS (
					SELECT 1 FROM paper_items pi JOIN questions q ON q.id = pi.question_id
					WHERE pi.paper_id = $1 AND (
						q.answer_source IN ('ai_generated', 'ai_unverified')
						OR (CASE WHEN jsonb_typeof(q.parts)='array' THEN jsonb_array_length(q.parts) ELSE 0 END = 0 AND q.answer_source = 'none' AND btrim(q.answer_latex) = '' AND btrim(q.analysis_latex) = '' AND COALESCE(pi.rubric_override, q.rubric, '[]'::jsonb) = '[]'::jsonb)
						OR (jsonb_typeof(q.parts)='array' AND jsonb_array_length(q.parts) > 0 AND btrim(q.answer_latex) = '' AND COALESCE(pi.rubric_override, q.rubric, '[]'::jsonb) = '[]'::jsonb AND EXISTS (
							SELECT 1 FROM jsonb_array_elements(q.parts) ep WHERE btrim(coalesce(ep->>'answerLatex',''))='' AND btrim(coalesce(ep->>'analysisLatex',''))='' AND coalesce(CASE WHEN jsonb_typeof(ep->'rubric')='array' THEN ep->'rubric' END, '[]'::jsonb)='[]'::jsonb
						))
					)
				)`, *meta.PaperID,
			).Scan(&missingTruth); qErr != nil {
				_ = tx.Rollback(ctx)
				return sqlcgen.Assignment{}, qErr
			}
			if missingTruth {
				solveBefore = true
			}
		}
		recheck := resolveStringPref(meta.RecheckMode, livePrefs.DefaultRecheckMode, fbRecheck, "smart")
		ts := s.now()
		assessDate := ts.In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly)
		if meta.AssessmentDate != nil {
			assessDate = *meta.AssessmentDate
		}
		assessSource := inferAssignmentAssessmentSource(meta.Title)
		if meta.AssessmentSource != nil {
			assessSource = *meta.AssessmentSource
		}
		clsIDCopy := meta.ClassID
		if _, err := qtx.InsertBatch(ctx, sqlcgen.InsertBatchParams{
			ID: batchID, OwnerID: ownerID, Title: meta.Title, ClassID: &clsIDCopy,
			PaperID: meta.PaperID, ProviderID: meta.ProviderID, ReferenceText: meta.ReferenceText,
			ReferenceFiles: []byte("[]"), Instructions: meta.Instructions, Published: false,
			ShowAnswers: meta.ShowAnswers, PromptTemplateID: resolvedPrompt, HighRes: highRes,
			SolveBeforeGrade: solveBefore, RecheckMode: recheck, CreatedAt: ts,
		}); err != nil {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE batches SET assessment_date=$2::text::date,assessment_source=$3 WHERE id=$1`, batchID, assessDate, assessSource); err != nil {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, err
		}
		created, err := qtx.InsertAssignment(ctx, sqlcgen.InsertAssignmentParams{
			QuestionSnapshot:           snapshot,
			QuestionSnapshotFigureKeys: figureKeys,
			ID:                         assignmentID, OwnerID: ownerID, ClassID: meta.ClassID, BatchID: batchID,
			Title: meta.Title, Description: meta.Description, Attachments: mustJSON(attachments),
			DueAt: meta.DueAt, AllowResubmit: meta.AllowResubmit, Status: "open",
			CreatedAt: ts, UpdatedAt: ts,
		})
		if err != nil {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, err
		}
		if err := setAssignmentAllowLate(ctx, tx, created.ID, meta.AllowLate); err != nil {
			_ = tx.Rollback(ctx)
			return sqlcgen.Assignment{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return sqlcgen.Assignment{}, err
		}
		return created, nil
	}
	return sqlcgen.Assignment{}, errConflict("并发冲突，请重试")
}

func inferAssignmentAssessmentSource(title string) string {
	for _, kw := range []string{"出门考", "出门测", "出口测", "随堂测"} {
		if strings.Contains(title, kw) {
			return "exit_ticket"
		}
	}
	for _, kw := range []string{"期中", "期末", "月考", "统考", "模拟考", "阶段测"} {
		if strings.Contains(title, kw) {
			return "exam"
		}
	}
	return "homework"
}

func resolveBoolPref(explicit, live, fallback *bool) bool {
	if explicit != nil {
		return *explicit
	}
	if live != nil {
		return *live
	}
	if fallback != nil {
		return *fallback
	}
	return false
}

func resolveStringPref(explicit, live, fallback *string, def string) string {
	if explicit != nil && *explicit != "" {
		return *explicit
	}
	if live != nil && *live != "" {
		return *live
	}
	if fallback != nil && *fallback != "" {
		return *fallback
	}
	return def
}
