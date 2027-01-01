package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

func (s *Service) handleListBatchSummariesFeed(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	ownerFilter := actor.ID
	if actor.Role == "admin" {
		ownerFilter = ""
	}
	rows, err := s.q.ListBatchFeedSummaries(r.Context(), ownerFilter)
	if err != nil {
		return err
	}
	meta, err := s.feedAssessments(r.Context(), ownerFilter)
	if err != nil {
		return err
	}
	out := make([]BatchFeedSummaryView, 0, len(rows))
	for _, row := range rows {
		counts := BatchCounts{
			Total:       int(row.TotalCount),
			Running:     int(row.RunningCount),
			Done:        int(row.DoneCount),
			Failed:      int(row.FailedCount),
			NeedsReview: int(row.NeedsReviewCount),
		}
		status := "queued"
		switch {
		case counts.Running > 0:
			status = "running"
		case counts.Failed > 0 && counts.Done == 0:
			status = "failed"
		case counts.Total > 0:
			status = "done"
		}
		out = append(out, BatchFeedSummaryView{
			assessmentMeta: meta[row.ID],
			ID:             row.ID,
			OwnerID:        row.OwnerID,
			Title:          row.Title,
			ClassID:        row.ClassID,
			PaperID:        ifaceStrPtr(row.PaperID),
			PaperTitle:     ifaceStrPtr(row.PaperTitle),
			Status:         status,
			Published:      row.Published,
			CreatedAt:      formatTime(row.CreatedAt),
			Counts:         counts,
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleListBatches(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	ownerFilter := actor.ID
	if actor.Role == "admin" {
		ownerFilter = ""
	}
	rows, err := s.q.ListBatchSummaries(r.Context(), ownerFilter)
	if err != nil {
		return err
	}
	pidSet := make(map[string]bool)
	for _, row := range rows {
		if row.PaperID != nil && *row.PaperID != "" {
			pidSet[*row.PaperID] = true
		}
	}
	autoDraftIDs := make(map[string]bool)
	if len(pidSet) > 0 {
		pids := make([]string, 0, len(pidSet))
		for pid := range pidSet {
			pids = append(pids, pid)
		}
		ps, err := s.q.ListPapersByIDs(r.Context(), pids)
		if err != nil {
			return err
		}
		for i := range ps {
			if isAutoDraftPaper(&ps[i]) {
				autoDraftIDs[ps[i].ID] = true
			}
		}
	}
	meta, err := s.feedAssessments(r.Context(), ownerFilter)
	if err != nil {
		return err
	}
	out := make([]BatchSummaryView, 0, len(rows))
	for _, row := range rows {
		b := sqlcgen.Batch{
			ID: row.ID, OwnerID: row.OwnerID, Title: row.Title, ClassID: row.ClassID,
			PaperID: row.PaperID, ProviderID: row.ProviderID, ReferenceText: row.ReferenceText,
			ReferenceFiles: row.ReferenceFiles, Instructions: row.Instructions,
			Published: row.Published, ShowAnswers: row.ShowAnswers, AiSummary: row.AiSummary,
			PromptTemplateID: row.PromptTemplateID, HighRes: row.HighRes,
			SolveBeforeGrade: row.SolveBeforeGrade, DraftStandard: row.DraftStandard,
			RecheckMode: row.RecheckMode, RequestID: row.RequestID,
			RequestFingerprint: row.RequestFingerprint, CreatedAt: row.CreatedAt,
		}
		mask := b.PaperID != nil && autoDraftIDs[*b.PaperID]
		view := toBatchView(b, mask)
		view.assessmentMeta = meta[row.ID]
		out = append(out, BatchSummaryView{
			BatchView: view,
			Counts: BatchCounts{
				Total:       int(row.TotalCount),
				Running:     int(row.RunningCount),
				Done:        int(row.DoneCount),
				Failed:      int(row.FailedCount),
				NeedsReview: int(row.NeedsReviewCount),
			},
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

type batchPatchReq struct {
	ClassID json.RawMessage `json:"classId"`
	assessmentMeta
	Title            strictOptionalString `json:"title"`
	ProviderID       json.RawMessage      `json:"providerId"`
	PromptTemplateID json.RawMessage      `json:"promptTemplateId"`
	HighRes          strictOptionalBool   `json:"highRes"`
	SolveBeforeGrade strictOptionalBool   `json:"solveBeforeGrade"`
	RecheckMode      strictOptionalString `json:"recheckMode"`
	Instructions     strictOptionalString `json:"instructions"`
}

func (s *Service) handlePatchBatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req batchPatchReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	hasClass, classID, err := parseOptionalNullableID(req.ClassID)
	if err != nil {
		return err
	}
	hasProv, provVal, err := parseOptionalNullableID(req.ProviderID)
	if err != nil {
		return err
	}
	hasPrompt, promptVal, err := parseOptionalNullableID(req.PromptTemplateID)
	if err != nil {
		return err
	}
	if !hasClass && req.AssessmentDate == nil && req.AssessmentSource == nil && !req.Title.Set && !hasProv && !hasPrompt && !req.HighRes.Set && !req.SolveBeforeGrade.Set && !req.RecheckMode.Set && !req.Instructions.Set {
		return errBadRequest("请提供至少一项需要修改的字段")
	}
	if req.Title.Set {
		tr := strings.TrimSpace(req.Title.Value)
		if tr == "" || len([]rune(tr)) > 200 || !noNul(tr) {
			return errBadRequest("数据校验失败")
		}
		req.Title.Value = tr
	}
	if req.Instructions.Set && (!noNul(req.Instructions.Value) || len([]rune(req.Instructions.Value)) > 100000) {
		return errBadRequest("数据校验失败")
	}
	if req.RecheckMode.Set && req.RecheckMode.Value != "off" && req.RecheckMode.Value != "smart" {
		return errBadRequest("数据校验失败")
	}

	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	if hasProv && provVal != nil {
		ok, err := resolveProviderAvailable(r.Context(), s.q, b.OwnerID, *provVal)
		if err != nil {
			return err
		}
		if !ok {
			return errBadRequest("不可用的模型接口")
		}
	}

	updated, err := withTransientRetry(r.Context(), func() (sqlcgen.Batch, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: prompt_templates -> batches
		if hasPrompt && promptVal != nil && !prompts.IsBuiltinID(*promptVal) {
			if _, err := qtx.LockPromptTemplateByID(r.Context(), *promptVal); err != nil && !db.IsNotFound(err) {
				return sqlcgen.Batch{}, err
			}
		}
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return sqlcgen.Batch{}, errNotFound("记录不存在")
			}
			return sqlcgen.Batch{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return sqlcgen.Batch{}, err
		}
		if hasPrompt && promptVal != nil {
			if err := validateGradePromptTemplateTx(r.Context(), qtx, live.OwnerID, *promptVal); err != nil {
				return sqlcgen.Batch{}, err
			}
		}
		if hasClass && derefStr(classID) != derefStr(live.ClassID) {
			if err := changeBatchClass(r.Context(), tx, live, classID); err != nil {
				return sqlcgen.Batch{}, err
			}
		}
		params := sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers, DraftStandard: live.DraftStandard,
		}
		if req.Title.Set {
			params.Title = req.Title.Value
		}
		if hasProv {
			params.ProviderID = provVal
		}
		if hasPrompt {
			params.PromptTemplateID = promptVal
		}
		if req.HighRes.Set {
			params.HighRes = req.HighRes.Value
		}
		if req.SolveBeforeGrade.Set {
			params.SolveBeforeGrade = req.SolveBeforeGrade.Value
		}
		if req.RecheckMode.Set {
			params.RecheckMode = req.RecheckMode.Value
		}
		if req.Instructions.Set {
			params.Instructions = req.Instructions.Value
		}
		policyChanged := (hasProv && derefStr(params.ProviderID) != derefStr(live.ProviderID)) ||
			(hasPrompt && derefStr(params.PromptTemplateID) != derefStr(live.PromptTemplateID)) ||
			(req.Instructions.Set && params.Instructions != live.Instructions)
		saved, err := updateBatchWithDraftGuardTx(r.Context(), tx, qtx, live, params, policyChanged, s.now())
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := req.assessmentMeta.save(r.Context(), tx, b.ID); err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Batch{}, err
		}
		return saved, nil
	})
	if err != nil {
		return err
	}
	return s.writeAssessment(w, r, http.StatusOK, updated)
}

func (s *Service) handleGetBatch(w http.ResponseWriter, r *http.Request) error {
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
	var paperSummary *BatchPaperSummary
	hideAutoDraft := false
	if b.PaperID != nil {
		p, pErr := s.q.GetPaperByID(r.Context(), *b.PaperID)
		if pErr == nil {
			if isAutoDraftPaper(&p) {
				hideAutoDraft = true
			} else {
				paperSummary = &BatchPaperSummary{
					ID: p.ID, Title: p.Title, Subject: p.Subject,
					Status: p.Status, SourceKind: p.SourceKind,
				}
			}
		}
	}
	subs, err := s.q.ListSubmissionsByBatchID(r.Context(), b.ID)
	if err != nil {
		return err
	}
	if err := s.applyStudentNames(r.Context(), subs); err != nil {
		return err
	}
	subViews := toSubmissionViews(subs)
	enrichSubmissionViews(r.Context(), s.pool, subViews)
	hashRows, err := s.q.ListSubmissionAssetHashesByBatchID(r.Context(), b.ID)
	if err != nil {
		return err
	}
	report, err := s.buildReport(r.Context(), b)
	if err != nil {
		return err
	}
	var meta assessmentMeta
	if err := s.loadAssessment(r.Context(), b.ID, &meta); err != nil {
		return err
	}
	batchView := toBatchView(b, hideAutoDraft)
	batchView.assessmentMeta = meta
	s.bridge.WriteJSON(w, http.StatusOK, BatchDetailView{
		ReportGate:     report.Gate,
		BatchView:      batchView,
		Paper:          paperSummary,
		Submissions:    subViews,
		DuplicatePages: buildBatchDuplicatePages(hashRows),
	})
	return nil
}

type publishPatchReq struct {
	Published   strictOptionalBool `json:"published"`
	ShowAnswers strictOptionalBool `json:"showAnswers"`
}

func (s *Service) handlePublishBatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req publishPatchReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	var retiredFigs, retiredCorrs []string
	updated, err := withTransientRetry(r.Context(), func() (sqlcgen.Batch, error) {
		retiredFigs, retiredCorrs = nil, nil
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		pub := live.Published
		if req.Published.Set {
			pub = req.Published.Value
		}
		if pub && !live.Published {
			subs, sErr := qtx.ListSubmissionsByBatchID(r.Context(), live.ID)
			if sErr != nil {
				return sqlcgen.Batch{}, sErr
			}
			if len(subs) > 0 {
				_, gate, gErr := grader.ReadReportRows(r.Context(), tx, live.ID, live.OwnerID)
				if gErr != nil {
					return sqlcgen.Batch{}, gErr
				}
				if !gate.CanGenerate {
					return sqlcgen.Batch{}, errConflict("当前批次仍有待复核、未完成或缺失结果的答卷，请先核清后再发布成绩")
				}
			}
		}
		show := live.ShowAnswers
		if req.ShowAnswers.Set {
			show = req.ShowAnswers.Value
		}
		saved, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: pub, ShowAnswers: show, DraftStandard: live.DraftStandard,
		})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if saved.Published && (!live.Published || saved.ShowAnswers != live.ShowAnswers) {
			if err := s.syncOfflineBatchStudentMistakesTx(r.Context(), tx, qtx, saved, s.now(), &retiredFigs, &retiredCorrs); err != nil {
				return sqlcgen.Batch{}, err
			}
		} else if live.Published && !saved.Published {
			if err := s.unpublishOfflineBatchStudentMistakesTx(r.Context(), tx, qtx, saved, s.now(), &retiredFigs, &retiredCorrs); err != nil {
				return sqlcgen.Batch{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Batch{}, err
		}
		return saved, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredAssets(context.Background(), retiredFigs, retiredCorrs, nil, nil)
	return s.writeAssessment(w, r, http.StatusOK, updated)
}

func ifaceStrPtr(v any) *string {
	switch x := v.(type) {
	case string:
		return &x
	case *string:
		return x
	default:
		return nil
	}
}
