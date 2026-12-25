package grading

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type draftQuestionSummary struct {
	No            string       `json:"no"`
	MaxScore      float64      `json:"maxScore"`
	StemLatex     string       `json:"stemLatex,omitempty"`
	AnswerLatex   string       `json:"answerLatex"`
	AnalysisLatex string       `json:"analysisLatex,omitempty"`
	KeySteps      []string     `json:"keySteps"`
	Rubric        []RubricItem `json:"rubric"`
}

type enrichedSubmissionResult struct {
	QuestionResultView
	PaperQuestion *PaperQuestionView    `json:"paperQuestion"`
	DraftQuestion *draftQuestionSummary `json:"draftQuestion"`
	MistakeID     *string               `json:"mistakeId"`
}

type submissionDetailView struct {
	SubmissionView
	Results []enrichedSubmissionResult `json:"results"`
}

func (s *Service) handleGetSubmission(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sub, b, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	rawResults, err := s.q.ListQuestionResultsBySubmissionID(r.Context(), sub.ID)
	if err != nil {
		return err
	}
	results, err := withHistoricalIDsTx(r.Context(), s.q, rawResults)
	if err != nil {
		return err
	}
	resIDs := make([]string, 0, len(results))
	qIDSet := make(map[string]bool)
	for _, qr := range results {
		resIDs = append(resIDs, qr.ID)
		if qr.QuestionID != nil && *qr.QuestionID != "" {
			qIDSet[*qr.QuestionID] = true
		}
	}
	qIDs := make([]string, 0, len(qIDSet))
	for qid := range qIDSet {
		qIDs = append(qIDs, qid)
	}

	pqMap := make(map[string]PaperQuestionView)
	if b.PaperID != nil {
		if pqs, pErr := s.q.ListPaperQuestionsByPaperID(r.Context(), *b.PaperID); pErr == nil {
			for _, pq := range pqs {
				pqMap[pq.ID] = toPaperQuestionView(pq)
			}
		}
	}
	histQMap := make(map[string]sqlcgen.ListQuestionsByIDsAndOwnerRow)
	if len(qIDs) > 0 {
		if qs, qErr := s.q.ListQuestionsByIDsAndOwner(r.Context(), sqlcgen.ListQuestionsByIDsAndOwnerParams{
			Column1: qIDs, OwnerID: b.OwnerID,
		}); qErr == nil {
			for _, q := range qs {
				histQMap[q.ID] = q
			}
		}
	}
	mistakeByRes := make(map[string]string)
	mistakeByQ := make(map[string]string)
	if len(resIDs) > 0 {
		if ms, mErr := s.q.ListMistakesByOwnerAndResultIDs(r.Context(), sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: b.OwnerID, Column2: resIDs,
		}); mErr == nil {
			for _, m := range ms {
				if m.QuestionResultID != nil {
					if _, exists := mistakeByRes[*m.QuestionResultID]; !exists {
						mistakeByRes[*m.QuestionResultID] = m.ID
					}
				}
			}
		}
	}
	if len(qIDs) > 0 {
		if ms, mErr := s.q.ListMistakesByOwnerAndQuestionIDs(r.Context(), sqlcgen.ListMistakesByOwnerAndQuestionIDsParams{
			OwnerID: b.OwnerID, Column2: qIDs,
		}); mErr == nil {
			for _, m := range ms {
				if m.QuestionID != nil {
					if _, exists := mistakeByQ[*m.QuestionID]; !exists {
						mistakeByQ[*m.QuestionID] = m.ID
					}
				}
				for _, rid := range parseStringSlice(m.HistoryResultIds) {
					if _, exists := mistakeByRes[rid]; !exists {
						mistakeByRes[rid] = m.ID
					}
				}
			}
		}
	}

	draftByNo := make(map[string]DraftStandardQuestion)
	if ds := parseDraftStandard(b.DraftStandard); ds != nil {
		for _, dq := range ds.Questions {
			draftByNo[normalizeQuestionNo(dq.No)] = dq
		}
	}

	enriched := make([]enrichedSubmissionResult, 0, len(results))
	for _, qr := range results {
		slotID := qr.PaperQuestionID
		if slotID == nil {
			slotID = qr.PaperItemID
		}
		var pqView *PaperQuestionView
		if slotID != nil {
			if sl, ok := pqMap[*slotID]; ok {
				if qr.QuestionID == nil || (sl.QuestionID != nil && *sl.QuestionID == *qr.QuestionID) {
					cp := sl
					pqView = &cp
				}
			}
		}
		if pqView == nil && qr.QuestionID != nil {
			if orig, ok := histQMap[*qr.QuestionID]; ok {
				v := poolQuestionToPaperQuestionView(orig, derefStr(b.PaperID), int(qr.OrderIndex), qr.QuestionNo, qr.MaxScore)
				pqView = &v
			}
		}
		var dqView *draftQuestionSummary
		if pqView == nil && qr.QuestionID == nil && slotID == nil && len(draftByNo) > 0 {
			if dq, ok := draftByNo[normalizeQuestionNo(qr.QuestionNo)]; ok {
				keySteps := make([]string, 0)
				if len(dq.Rubric) > 0 {
					for _, rb := range dq.Rubric {
						rule := strings.TrimSpace(rb.Rule)
						pts := rb.Points
						if rule != "" {
							keySteps = append(keySteps, fmt.Sprintf("%s（%s 分 · %s）", rb.Step, formatCompactNumber(&pts), rule))
						} else {
							keySteps = append(keySteps, fmt.Sprintf("%s（%s 分）", rb.Step, formatCompactNumber(&pts)))
						}
					}
				} else if strings.TrimSpace(dq.AnalysisLatex) != "" {
					for _, line := range strings.Split(dq.AnalysisLatex, "\n") {
						if tr := strings.TrimSpace(line); tr != "" {
							keySteps = append(keySteps, tr)
						}
					}
				}
				dqView = &draftQuestionSummary{
					No:            dq.No,
					MaxScore:      dq.MaxScore,
					StemLatex:     dq.StemLatex,
					AnswerLatex:   dq.AnswerLatex,
					AnalysisLatex: dq.AnalysisLatex,
					KeySteps:      keySteps,
					Rubric:        dq.Rubric,
				}
			}
		}
		var mid *string
		if id, ok := mistakeByRes[qr.ID]; ok {
			mid = &id
		} else if qr.QuestionID != nil {
			if id, ok := mistakeByQ[*qr.QuestionID]; ok {
				mid = &id
			}
		}
		enriched = append(enriched, enrichedSubmissionResult{
			QuestionResultView: toQuestionResultView(qr),
			PaperQuestion:      pqView,
			DraftQuestion:      dqView,
			MistakeID:          mid,
		})
	}
	subView := toSubmissionView(sub)
	enrichSubmissionDetail(r.Context(), s.pool, &subView, enriched)
	s.bridge.WriteJSON(w, http.StatusOK, submissionDetailView{
		SubmissionView: subView,
		Results:        enriched,
	})
	return nil
}

func (s *Service) handleDeleteSubmission(w http.ResponseWriter, r *http.Request) error {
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

	type delSubOut struct {
		liveSub       sqlcgen.Submission
		preservedKeys map[string]bool
		sliceKeys     []string
		resultIDs     []string
		ownerID       string
	}
	out, err := withTransientRetry(r.Context(), func() (delSubOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return delSubOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions -> assignment_submissions
		liveBatch, err := qtx.LockBatchByID(r.Context(), sub.BatchID)
		if err != nil {
			if db.IsNotFound(err) {
				return delSubOut{}, errNotFound("记录不存在")
			}
			return delSubOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return delSubOut{}, err
		}
		liveSub, err := qtx.LockSubmissionByID(r.Context(), sub.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return delSubOut{}, errNotFound("记录不存在")
			}
			return delSubOut{}, err
		}
		if liveSub.Status == "grading" || liveSub.Status == "queued" {
			return delSubOut{}, errConflict("请等待批改完成")
		}
		subResults, err := qtx.ListQuestionResultsBySubmissionID(r.Context(), liveSub.ID)
		if err != nil {
			return delSubOut{}, err
		}
		var sliceKeys, resultIDs []string
		for _, qr := range subResults {
			if qr.Status == "regrading" {
				return delSubOut{}, errConflict("请等待单题重批完成")
			}
			resultIDs = append(resultIDs, qr.ID)
			if qr.AnswerSliceKey != nil && *qr.AnswerSliceKey != "" {
				sliceKeys = append(sliceKeys, *qr.AnswerSliceKey)
			}
		}
		if isSolveLeaseActive(liveBatch.DraftStandard, s.now()) {
			if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && derefStr(ds.SourceSubmissionID) == liveSub.ID {
				return delSubOut{}, errConflict("该答卷正在用于生成批次共享标准，请等待完成")
			}
		}
		preserved := make(map[string]bool)
		if linkedAs, aErr := qtx.GetAssignmentSubmissionBySubmissionID(r.Context(), &liveSub.ID); aErr == nil {
			lockedAs, lErr := qtx.LockAssignmentSubmissionByID(r.Context(), linkedAs.ID)
			if lErr == nil {
				for _, f := range parseSourceAssets(lockedAs.Files) {
					preserved[f.Key] = true
				}
				if err := qtx.ResetAssignmentSubmissionOnSubDelete(r.Context(), sqlcgen.ResetAssignmentSubmissionOnSubDeleteParams{
					ID: lockedAs.ID, UpdatedAt: s.now(),
				}); err != nil {
					return delSubOut{}, err
				}
			}
		}
		if err := qtx.DeleteSubmissionByID(r.Context(), liveSub.ID); err != nil {
			return delSubOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return delSubOut{}, err
		}
		return delSubOut{
			liveSub: liveSub, preservedKeys: preserved, sliceKeys: sliceKeys,
			resultIDs: resultIDs, ownerID: liveBatch.OwnerID,
		}, nil
	})
	if err != nil {
		return err
	}

	bg := context.Background()
	var relUndo releasedUndoAssets
	for _, rid := range out.resultIDs {
		mergeReleased(&relUndo, s.undo.InvalidateResult(rid))
	}
	for _, f := range parseSourceAssets(out.liveSub.SourceFiles) {
		if !out.preservedKeys[f.Key] {
			k := f.Key
			s.deleteStorageKeys(bg, &k)
		}
	}
	for _, k := range out.sliceKeys {
		kk := k
		s.deleteStorageKeys(bg, &kk)
	}
	s.deleteStorageKeys(bg, out.liveSub.ExportKey, out.liveSub.ExportDetailedKey)
	s.removeSubmissionPages(bg, out.liveSub)
	s.cleanupRetiredAssets(bg, relUndo.Figures, relUndo.Corrections, relUndo.Slices, []string{out.ownerID})
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) handleGetSubmissionPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	pageNum, err := strconv.Atoi(strings.TrimSpace(chi.URLParam(r, "page")))
	if err != nil || pageNum < 1 {
		return errBadRequest("数据校验失败")
	}
	resolution := strings.TrimSpace(r.URL.Query().Get("resolution"))
	if resolution == "" {
		resolution = "preview"
	}
	if resolution != "preview" && resolution != "full" {
		return errBadRequest("数据校验失败")
	}
	sub, _, err := s.readSub(r.Context(), actor, sid)
	if err != nil {
		return err
	}
	if pageNum > int(sub.PageCount) {
		return errNotFound("答卷页图不存在")
	}
	if s.store == nil {
		return errNotFound("答卷页图不存在")
	}
	setID := sub.ID
	if sub.RenderedPageSetID != nil && *sub.RenderedPageSetID != "" {
		setID = *sub.RenderedPageSetID
	}
	key := pageStorageKey("submission", setID, pageNum, resolution)
	data, err := s.store.Get(r.Context(), key, 16*1024*1024)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			// Fallback to alternate resolution if requested one is absent
			alt := "preview"
			if resolution == "preview" {
				alt = "full"
			}
			key = pageStorageKey("submission", setID, pageNum, alt)
			data, err = s.store.Get(r.Context(), key, 16*1024*1024)
		}
		if err != nil {
			return errNotFound("答卷页图不存在")
		}
	}
	etag := assets.ComputeETag(key, len(data))
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
	return nil
}
