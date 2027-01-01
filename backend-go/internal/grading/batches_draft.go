package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type solveAnchorReq struct {
	SubmissionID *string `json:"submissionId"`
}

func (s *Service) handleSolveAnchor(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req solveAnchorReq
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if req.SubmissionID != nil && !validIDRe.MatchString(*req.SubmissionID) {
		return errBadRequest("数据校验失败")
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	updated, err := withTransientRetry(r.Context(), func() (sqlcgen.Batch, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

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
		if live.PaperID != nil {
			if p, pErr := qtx.GetPaperByID(r.Context(), *live.PaperID); pErr == nil && !isAutoDraftPaper(&p) {
				return sqlcgen.Batch{}, errConflict("当前批次已关联结构化试卷，无需生成草稿标准")
			}
		}
		if isSolveLeaseActive(live.DraftStandard, s.now()) {
			return sqlcgen.Batch{}, errConflict("正在生成批次草稿标准，请稍候")
		}

		var src *sqlcgen.Submission
		if req.SubmissionID != nil {
			sub, sErr := qtx.GetSubmissionByID(r.Context(), *req.SubmissionID)
			if sErr != nil {
				if db.IsNotFound(sErr) {
					return sqlcgen.Batch{}, errNotFound("记录不存在")
				}
				return sqlcgen.Batch{}, sErr
			}
			if sub.BatchID != live.ID {
				return sqlcgen.Batch{}, errBadRequest("所选答卷不属于当前批次")
			}
			src = &sub
		} else {
			subs, err := qtx.ListSubmissionsByBatchID(r.Context(), live.ID)
			if err != nil {
				return sqlcgen.Batch{}, err
			}
			sort.Slice(subs, func(i, j int) bool {
				di, dj := 1, 1
				if subs[i].Status == "done" {
					di = 0
				}
				if subs[j].Status == "done" {
					dj = 0
				}
				if di != dj {
					return di < dj
				}
				if !subs[i].CreatedAt.Equal(subs[j].CreatedAt) {
					return subs[i].CreatedAt.Before(subs[j].CreatedAt)
				}
				return subs[i].ID < subs[j].ID
			})
			for i := range subs {
				if len(parseSourceAssets(subs[i].SourceFiles)) > 0 {
					src = &subs[i]
					break
				}
			}
		}
		if src == nil {
			return sqlcgen.Batch{}, errBadRequest("请先上传至少 1 份答卷后再生成批次共享标准")
		}

		token := uuid.NewString()
		oldDS := parseDraftStandard(live.DraftStandard)
		var prevTime, genAt *string
		var prevQs []DraftStandardQuestion
		if oldDS != nil {
			prevTime = &oldDS.UpdatedAt
			genAt = oldDS.GeneratedAt
			prevQs = oldDS.Questions
		}
		ts := s.now()
		if prevTime != nil {
			if pt, pErr := parseISO(*prevTime); pErr == nil {
				ts = nextUpdatedAt(ts, pt)
			}
		}
		tsStr := formatTime(ts)
		if prevQs == nil {
			prevQs = []DraftStandardQuestion{}
		}
		nextDS := DraftStandard{
			Status:             "solving",
			SourceSubmissionID: strPtr(src.ID),
			SolvingToken:       &token,
			SolvingOwner:       strPtr("job"),
			SolvingStartedAt:   &tsStr,
			GeneratedAt:        genAt,
			UpdatedAt:          tsStr,
			Error:              nil,
			Questions:          prevQs,
		}
		saved, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: true,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers,
			DraftStandard: mustJSON(nextDS),
		})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := s.enqueueSolveAnchorTx(r.Context(), tx, live.ID, src.ID, token); err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := publishBatchDraftEventTx(r.Context(), tx, live.ID, "solving", "正在独立求解生成批次共享标准"); err != nil {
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
	return s.writeAssessment(w, r, http.StatusAccepted, updated)
}

func (s *Service) handlePatchDraftStandard(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var rawReq struct {
		Questions         []DraftStandardQuestion `json:"questions"`
		ExpectedUpdatedAt json.RawMessage         `json:"expectedUpdatedAt"`
	}
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &rawReq); err != nil {
		return err
	}
	hasExpUpd, expUpdVal, err := parseOptionalNullableString(rawReq.ExpectedUpdatedAt, 1, 64)
	if err != nil {
		return err
	}
	if len(rawReq.Questions) == 0 || len(rawReq.Questions) > 500 {
		return errBadRequest("草稿标准至少包含 1 道题目")
	}
	seenNo := make(map[string]bool, len(rawReq.Questions))
	normQs := make([]DraftStandardQuestion, 0, len(rawReq.Questions))
	for _, q := range rawReq.Questions {
		q.No = strings.TrimSpace(q.No)
		if q.No == "" || len([]rune(q.No)) > 64 || !noNul(q.No) || !isValidScore(q.MaxScore) {
			return errBadRequest("数据校验失败")
		}
		if q.Kind == "" {
			q.Kind = "written"
		}
		if !allowedQuestionKinds[q.Kind] || !noNul(q.StemLatex) || !noNul(q.AnswerLatex) || !noNul(q.AnalysisLatex) ||
			len([]rune(q.StemLatex)) > 100000 || len([]rune(q.AnswerLatex)) > 100000 || len([]rune(q.AnalysisLatex)) > 100000 {
			return errBadRequest("数据校验失败")
		}
		nk := normalizeQuestionNo(q.No)
		if seenNo[nk] {
			return errBadRequest("草稿标准中存在重复题号")
		}
		seenNo[nk] = true
		if len(q.Rubric) > 30 {
			return errBadRequest("数据校验失败")
		}
		rawIDs := make([]string, len(q.Rubric))
		for i, rb := range q.Rubric {
			rb.Step = strings.TrimSpace(rb.Step)
			if rb.Step == "" || len([]rune(rb.Step)) > 400 || !noNul(rb.Step) ||
				!noNul(rb.Rule) || len([]rune(rb.Rule)) > 1000 || !isValidScore(rb.Points) {
				return errBadRequest("数据校验失败")
			}
			q.Rubric[i] = rb
			rawIDs[i] = rb.ID
		}
		allocIDs := allocateUniqueIDs(rawIDs, "r-")
		for i := range q.Rubric {
			q.Rubric[i].ID = allocIDs[i]
		}
		if q.Rubric == nil {
			q.Rubric = []RubricItem{}
		}
		normQs = append(normQs, q)
	}

	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}
	updated, err := withTransientRetry(r.Context(), func() (sqlcgen.Batch, error) {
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
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return sqlcgen.Batch{}, err
		}
		if isSolveLeaseActive(live.DraftStandard, s.now()) {
			return sqlcgen.Batch{}, errConflict("正在自动求解批次草稿标准，请等待完成后再编辑")
		}
		oldDS := parseDraftStandard(live.DraftStandard)
		if hasExpUpd {
			if expUpdVal == nil {
				if oldDS != nil {
					return sqlcgen.Batch{}, errConflict("批次草稿标准已由其他页面或自动定锚创建，请刷新核对后再保存")
				}
			} else if oldDS == nil || oldDS.UpdatedAt != *expUpdVal {
				return sqlcgen.Batch{}, errConflict("批次草稿标准刚刚已在其他页面被修改，请刷新核对后再保存")
			}
		}
		ts := s.now()
		var srcSubID, genAt *string
		if oldDS != nil {
			if pt, pErr := parseISO(oldDS.UpdatedAt); pErr == nil {
				ts = nextUpdatedAt(ts, pt)
			}
			srcSubID = oldDS.SourceSubmissionID
			genAt = oldDS.GeneratedAt
		}
		tsStr := formatTime(ts)
		nextDS := DraftStandard{
			Status:             "ready",
			SourceSubmissionID: srcSubID,
			GeneratedAt:        genAt,
			UpdatedAt:          tsStr,
			Questions:          normQs,
		}
		saved, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers,
			DraftStandard: mustJSON(nextDS),
		})
		if err != nil {
			return sqlcgen.Batch{}, err
		}
		if err := publishBatchDraftEventTx(r.Context(), tx, live.ID, "ready", "批次草稿标准已更新"); err != nil {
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

func (s *Service) handleDeleteDraftStandard(w http.ResponseWriter, r *http.Request) error {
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
	_, err = withTransientRetry(r.Context(), func() (struct{}, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return struct{}{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)
		live, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return struct{}{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return struct{}{}, err
		}
		if isSolveLeaseActive(live.DraftStandard, s.now()) {
			return struct{}{}, errConflict("正在自动求解批次草稿标准，暂不可清空")
		}
		if _, err := qtx.UpdateBatch(r.Context(), sqlcgen.UpdateBatchParams{
			ID: live.ID, Title: live.Title, PaperID: live.PaperID,
			ProviderID: live.ProviderID, PromptTemplateID: live.PromptTemplateID,
			HighRes: live.HighRes, SolveBeforeGrade: live.SolveBeforeGrade,
			RecheckMode: live.RecheckMode, Instructions: live.Instructions,
			Published: live.Published, ShowAnswers: live.ShowAnswers,
			DraftStandard: nil,
		}); err != nil {
			return struct{}{}, err
		}
		if err := publishBatchDraftEventTx(r.Context(), tx, live.ID, "cleared", "已清空批次草稿标准"); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, tx.Commit(r.Context())
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func isAutoGeneratedDraftStandard(raw []byte) bool {
	ds := parseDraftStandard(raw)
	if ds == nil {
		return false
	}
	if ds.Status == "solving" || ds.Status == "generating" || ds.Status == "failed" {
		return true
	}
	if ds.SourceSubmissionID == nil || strings.TrimSpace(*ds.SourceSubmissionID) == "" {
		return false
	}
	if ds.GeneratedAt == nil || strings.TrimSpace(*ds.GeneratedAt) == "" {
		return false
	}
	updAt, err := parseISO(ds.UpdatedAt)
	if err != nil {
		return false
	}
	return updatedAtEqual(*ds.GeneratedAt, updAt)
}

func updateBatchWithDraftGuardTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.Batch,
	params sqlcgen.UpdateBatchParams,
	policyChanged bool,
	now time.Time,
) (sqlcgen.Batch, error) {
	cleared, err := maybeInvalidateDraftOnPatchTx(ctx, tx, qtx, live, &params, policyChanged, now)
	if err != nil {
		return sqlcgen.Batch{}, err
	}
	saved, err := qtx.UpdateBatch(ctx, params)
	if err != nil {
		return sqlcgen.Batch{}, err
	}
	if cleared {
		if err := publishBatchDraftEventTx(ctx, tx, live.ID, "cleared", "已失效旧草稿标准"); err != nil {
			return sqlcgen.Batch{}, err
		}
	}
	return saved, nil
}

func maybeInvalidateDraftOnPatchTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.Batch,
	params *sqlcgen.UpdateBatchParams,
	policyChanged bool,
	now time.Time,
) (bool, error) {
	if !isAutoGeneratedDraftStandard(live.DraftStandard) {
		return false, nil
	}
	if live.PaperID != nil && *live.PaperID != "" {
		if p, pErr := qtx.GetPaperByID(ctx, *live.PaperID); pErr == nil && !isAutoDraftPaper(&p) {
			return false, nil
		}
	}
	if live.SolveBeforeGrade && !params.SolveBeforeGrade {
		params.DraftStandard = nil
		return true, nil
	}
	if !params.SolveBeforeGrade || !policyChanged || isSolveLeaseActive(live.DraftStandard, now) {
		return false, nil
	}
	var busy bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM submissions WHERE batch_id = $1 AND status IN ('queued', 'grading')
	) OR EXISTS (
		SELECT 1 FROM question_results qr
		JOIN submissions s ON s.id = qr.submission_id
		WHERE s.batch_id = $1 AND qr.status = 'regrading'
	)`, live.ID).Scan(&busy)
	if err != nil || busy {
		return false, err
	}
	params.DraftStandard = nil
	return true, nil
}
