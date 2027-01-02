package exports

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

// StudentMistakeExportRequest supports both POST JSON body and GET query filters.
type StudentMistakeExportRequest struct {
	history.Filter
	pool                *pgxpool.Pool
	subSources          []string
	Title               string   `json:"title"`
	Format              string   `json:"format"`
	IncludeAnswers      *bool    `json:"includeAnswers"`
	IncludeAnalysis     *bool    `json:"includeAnalysis"`
	IncludeStudentWrong *bool    `json:"includeStudentWrong"`
	Favorite            *bool    `json:"favorite"`
	Corrected           *bool    `json:"corrected"`
	MistakeIDs          []string `json:"mistakeIds"`
}

// LoadStudentMistakesDocument loads a student's own mistakes into ExportDocument
// while strictly enforcing batch.published, assignment_submissions.state == 'returned',
// batch.show_answers, visible historical fallback, and recursive media anti-leakage.
func LoadStudentMistakesDocument(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	req StudentMistakeExportRequest,
	wantAnswers, wantAnalysis, wantWrong bool,
) (*ExportDocument, error) {
	if err := req.normalizeMultiSource(); err != nil {
		return nil, errBadRequest(err.Error())
	}
	rows, err := fetchStudentMistakeRows(ctx, q, actor, req)
	if err != nil {
		return nil, err
	}

	rows, selected, err := selectHistory(ctx, actor.ID, req, rows)
	if err != nil {
		return nil, err
	}
	var qrIDs, pqIDs, qIDs []string
	histByMistake := make([][]string, len(rows))
	for i, m := range rows {
		hist := DecodeJSON[[]string](m.HistoryResultIds)
		histByMistake[i] = hist
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			qrIDs = append(qrIDs, *m.QuestionResultID)
		}
		for _, hid := range hist {
			if hid != "" {
				qrIDs = append(qrIDs, hid)
			}
		}
		if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
			pqIDs = append(pqIDs, *m.PaperQuestionID)
		}
		if m.QuestionID != nil && *m.QuestionID != "" {
			qIDs = append(qIDs, *m.QuestionID)
		}
	}

	qrByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow)
	var subIDs []string
	var missingQIDResultIDs []string
	if len(qrIDs) > 0 {
		qrs, err := q.ListQuestionResultsByIDs(ctx, uniqueStrings(qrIDs))
		if err != nil {
			return nil, err
		}
		for _, r := range qrs {
			qrByID[r.ID] = r
			subIDs = append(subIDs, r.SubmissionID)
			if slotID := firstNonEmpty(ptrStr(r.PaperQuestionID), ptrStr(r.PaperItemID)); slotID != "" {
				pqIDs = append(pqIDs, slotID)
			}
			if r.QuestionID != nil && *r.QuestionID != "" {
				qIDs = append(qIDs, *r.QuestionID)
			} else {
				missingQIDResultIDs = append(missingQIDResultIDs, r.ID)
			}
		}
	}

	histIDMap := make(map[string]historicalIDState)
	if len(missingQIDResultIDs) > 0 {
		relM, err := q.ListMistakesByQuestionResultIDs(ctx, uniqueStrings(missingQIDResultIDs))
		if err != nil {
			return nil, err
		}
		links := make([]historicalMistakeLink, 0, len(relM))
		for _, rm := range relM {
			links = append(links, historicalMistakeLink{
				QuestionResultID: ptrStr(rm.QuestionResultID),
				QuestionID:       ptrStr(rm.QuestionID),
			})
			if rm.QuestionID != nil && *rm.QuestionID != "" {
				qIDs = append(qIDs, *rm.QuestionID)
			}
		}
		histIDMap = buildHistoricalResultIDMap(links)
	}

	subByID := make(map[string]sqlcgen.ListSubmissionsByIDsRow)
	var batchIDs []string
	if len(subIDs) > 0 {
		subs, err := q.ListSubmissionsByIDs(ctx, uniqueStrings(subIDs))
		if err != nil {
			return nil, err
		}
		for _, s := range subs {
			if ptrStr(s.StudentID) != actor.ID {
				continue
			}
			subByID[s.ID] = s
			batchIDs = append(batchIDs, s.BatchID)
		}
	}

	batchByID := make(map[string]sqlcgen.ListBatchesByIDsRow)
	sourceArgs := sqlcgen.ListStudentExportSourcesParams{Column1: actor.ID, Column2: uniqueStrings(subIDs)}
	sources, err := q.ListStudentExportSources(ctx, sourceArgs)
	if err != nil {
		return nil, err
	}
	visible := make(map[string]bool, len(sources))
	for _, src := range sources {
		visible[src.ID] = src.ShowAnswers
	}
	if len(batchIDs) > 0 {
		uBatches := uniqueStrings(batchIDs)
		batches, err := q.ListBatchesByIDs(ctx, uBatches)
		if err != nil {
			return nil, err
		}
		for _, b := range batches {
			batchByID[b.ID] = b
		}
	}

	pqByID := make(map[string]*sqlcgen.ListPaperQuestionsByIDsRow)
	if len(pqIDs) > 0 {
		pqs, err := q.ListPaperQuestionsByIDs(ctx, uniqueStrings(pqIDs))
		if err != nil {
			return nil, err
		}
		for i := range pqs {
			pqByID[pqs[i].ID] = &pqs[i]
			if pqs[i].QuestionID != "" {
				qIDs = append(qIDs, pqs[i].QuestionID)
			}
		}
	}
	poolByID := make(map[string]*sqlcgen.ListQuestionsByIDsRow)
	if len(qIDs) > 0 {
		qs, err := q.ListQuestionsByIDs(ctx, uniqueStrings(qIDs))
		if err != nil {
			return nil, err
		}
		for i := range qs {
			poolByID[qs[i].ID] = &qs[i]
		}
	}

	items := make([]ExportQuestion, 0, len(rows))
	for idx, m := range rows {
		orderedCands := orderedResultCandidates(ptrStr(m.QuestionResultID), histByMistake[idx])
		attempt := selected[idx]
		if attempt.ResultID != "" {
			orderedCands = []string{attempt.ResultID}
		}
		hasAnyGradedRef := len(orderedCands) > 0 || ptrStr(m.PaperQuestionID) != "" || ptrStr(m.QuestionID) != ""

		var visQR *sqlcgen.ListQuestionResultsByIDsRow
		var visBatch *sqlcgen.ListBatchesByIDsRow
		for _, rid := range orderedCands {
			qr, ok := qrByID[rid]
			if !ok {
				continue
			}
			sub, ok := subByID[qr.SubmissionID]
			if !ok {
				continue
			}
			batch, ok := batchByID[sub.BatchID]
			if !ok {
				continue
			}
			// Authorize each submission independently, as in history.Student.
			// Membership and release apply to the selected attempt's own class.
			if show, ok := visible[sub.ID]; ok && batch.Published {
				batch.ShowAnswers = show && batch.ShowAnswers
				qrCopy, bCopy := qr, batch
				visQR, visBatch = &qrCopy, &bCopy
				break
			}
		}

		if attempt.ResultID != "" && (visQR == nil || visQR.SubmissionID != attempt.SubmissionID || visBatch.ID != attempt.BatchID) {
			return nil, errForbidden("作业可见范围已变化，请刷新后重试")
		}
		canViewBatchResult := visQR != nil && visBatch != nil
		isOrphanGraded := !canViewBatchResult && hasAnyGradedRef
		allowAnswers := false
		if canViewBatchResult {
			allowAnswers = visBatch.ShowAnswers && (attempt.ResultID == "" || attempt.ShowAnswers)
		} else {
			allowAnswers = !isOrphanGraded
		}
		effectiveAnswers := wantAnswers && allowAnswers
		effectiveAnalysis := wantAnalysis && effectiveAnswers

		var safePQ *sqlcgen.ListPaperQuestionsByIDsRow
		var safePool *sqlcgen.ListQuestionsByIDsRow
		var dq *DraftStandardQuestion
		unverifiedAI := false
		mStem, mAna, mSVG, mImgKey, mMode := m.StemLatex, m.AnalysisLatex, ptrStr(m.FigureSvg), ptrStr(m.FigureImageKey), m.FigureMode
		mistakeFirst := true

		attempt.ShowAnswers = canViewBatchResult && allowAnswers
		snapshot := attempt.Snapshot(SanitizeSVG)
		if snapshot != nil {
			// Do not resolve or merge any live content into a frozen question.
			mStem, mAna, mSVG, mImgKey, mMode = "", "", "", "", "auto"
		} else if canViewBatchResult {
			fellBackToHistory := visQR.ID != ptrStr(m.QuestionResultID)
			qrQID := ptrStr(visQR.QuestionID)
			slotCleared := false
			if qrQID == "" {
				if hs, ok := histIDMap[visQR.ID]; ok {
					if hs.Conflict {
						slotCleared = true
					} else {
						qrQID = hs.QuestionID
					}
				}
			}
			slotID := ""
			if !slotCleared {
				if !fellBackToHistory {
					slotID = firstNonEmpty(ptrStr(m.PaperQuestionID), ptrStr(visQR.PaperQuestionID), ptrStr(visQR.PaperItemID))
				} else {
					slotID = firstNonEmpty(ptrStr(visQR.PaperQuestionID), ptrStr(visQR.PaperItemID))
				}
			}
			var ownedSlot *sqlcgen.ListPaperQuestionsByIDsRow
			if cand := pqByID[slotID]; cand != nil && cand.OwnerID == visBatch.OwnerID {
				ownedSlot = cand
			}
			// Never adopt rebound slot.QuestionID when both qr.QuestionID and m.QuestionID are empty.
			resolvedQID := firstNonEmpty(qrQID, ptrStr(m.QuestionID))
			if cand := poolByID[resolvedQID]; cand != nil && cand.OwnerID == visBatch.OwnerID {
				safePool = cand
			}
			var conflictCleared bool
			mStem, mAna, mSVG, mImgKey, mMode, safePQ, conflictCleared = cleanHistoricalMistakeFields(
				mStem, mAna, mSVG, mImgKey, mMode, ptrStr(m.QuestionID), qrQID,
				ptrStr(visQR.WrongExcerptLatex), ownedSlot, safePool,
			)
			if safePQ == nil && safePool == nil && !slotCleared && resolvedQID == "" && slotID == "" {
				dq = findDraftStandardQuestion(visBatch.DraftStandard, visQR.QuestionNo)
			}
			draftConfirmed := false
			if dq != nil {
				ds := DecodeJSON[DraftStandard](visBatch.DraftStandard)
				draftConfirmed = ds.Status == "ready" && dq.TeacherConfirmed && !hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)
			}
			unverifiedAI = isUnverifiedExportPaperSlot(safePQ) ||
				isUnverifiedExportPoolQuestion(safePool) ||
				(safePQ == nil && safePool == nil && ((dq != nil && !draftConfirmed) || (dq == nil && isNonNullJSON(visBatch.DraftStandard)))) ||
				(dq != nil && hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)) ||
				hasUnresolvedExportAnalysisTextWarning(mAna)
			if attempt.ResultID != "" && (safePool != nil || safePQ != nil) {
				// A fallback must not backfill an absent live figure from the cached mistake.
				mStem, mSVG, mImgKey, mMode = "", "", "", "auto"
				mistakeFirst = false
			}
			if conflictCleared {
				mistakeFirst = false
			}
			if fellBackToHistory {
				// Only use media and analysis from the authorized attempt.
				mImgKey, mSVG, mAna = "", "", ""
				mistakeFirst = false
			}
		} else if !isOrphanGraded {
			// Pure student self-created personal mistake (never linked to any teacher batch/paper/question).
			mistakeFirst = true
			unverifiedAI = hasUnresolvedExportAnalysisTextWarning(mAna)
		} else {
			// Unpublished, unreturned, withdrawn, or deleted-batch graded mistake: fail-closed on ALL media & answers.
			mImgKey = ""
			mSVG = ""
			mAna = ""
			safePQ = nil
			safePool = nil
		}

		if unverifiedAI {
			effectiveAnswers = false
			effectiveAnalysis = false
		}
		if !effectiveAnalysis {
			mAna = ""
		}
		eq := buildQuestionFromSources(
			fmt.Sprintf("sm:%s:%d", m.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			safePQ, safePool, mStem, mAna, mSVG, mImgKey, mMode,
			dq, 5, effectiveAnswers, effectiveAnalysis, mistakeFirst,
		)
		if unverifiedAI {
			stripUnverifiedStudentAnswers(&eq)
		}
		if snapshot != nil {
			eq.useSnapshot(snapshot, attempt.MaxScore, effectiveAnswers, effectiveAnalysis)
		} else if attempt.NeedsFallback(snapshot) {
			eq.StemLatex = "【历史题面不可还原，以下为当前版本】" + eq.StemLatex
		}
		if isOrphanGraded || !allowAnswers {
			stripAllQuestionRasterAndUnreleasedMedia(&eq, isOrphanGraded || snapshot == nil)
		}
		if visQR != nil && (req.RequiresAttempt() || visQR.ID != ptrStr(m.QuestionResultID) || m.StudentWrongLatex == "") {
			m.StudentWrongLatex = visQR.StudentAnswerLatex
		}
		if wantWrong && strings.TrimSpace(m.StudentWrongLatex) != "" {
			eq.StudentRecord = &StudentWrongRecord{
				StudentAnswerLatex: strings.TrimSpace(m.StudentWrongLatex),
			}
		}
		items = append(items, eq)
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "个人错题巩固卷"
	}
	return &ExportDocument{
		Title:     title,
		Subtitle:  fmt.Sprintf("共 %d 题 · 学生：%s", len(items), actor.Username),
		Questions: items,
		verifyAccess: func() error {
			live, err := q.ListStudentExportSources(ctx, sourceArgs)
			if err != nil {
				return err
			}
			if !slices.Equal(sources, live) {
				return errForbidden("作业可见范围已变化，请刷新后重试")
			}
			return nil
		},
	}, nil
}

func fetchStudentMistakeRows(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	req StudentMistakeExportRequest,
) ([]sqlcgen.ListMistakesByIDsRow, error) {
	var rows []sqlcgen.ListMistakesByIDsRow
	if len(req.MistakeIDs) > 0 {
		fetched, err := q.ListMistakesByIDs(ctx, uniqueStrings(req.MistakeIDs))
		if err != nil {
			return nil, err
		}
		byID := make(map[string]sqlcgen.ListMistakesByIDsRow, len(fetched))
		for _, r := range fetched {
			byID[r.ID] = r
		}
		for _, id := range uniqueStrings(req.MistakeIDs) {
			m, ok := byID[id]
			if !ok {
				return nil, errNotFound("记录不存在")
			}
			if m.OwnerID != actor.ID {
				return nil, errForbidden("没有权限")
			}
			if req.MatchMastery(m.Mastered) {
				rows = append(rows, m)
			}
		}
	} else {
		all, err := q.ListStudentMistakesByOwner(ctx, actor.ID)
		if err != nil {
			return nil, err
		}
		for _, r := range all {
			if !req.MatchMastery(r.Mastered) {
				continue
			}
			if req.Favorite != nil && r.Favorite != *req.Favorite {
				continue
			}
			if req.Corrected != nil {
				corrs := DecodeJSON[[]any](r.Corrections)
				if (len(corrs) > 0) != *req.Corrected {
					continue
				}
			}
			rows = append(rows, sqlcgen.ListMistakesByIDsRow(r))
			if len(rows) >= maxWorksheetIDs && !req.RequiresAttempt() {
				break
			}
		}
	}
	if len(rows) == 0 {
		return nil, errConflict("暂无可导出的错题记录")
	}
	return rows, nil
}

func orderedResultCandidates(currentID string, histIDs []string) []string {
	out := make([]string, 0, 1+len(histIDs))
	seen := make(map[string]struct{}, 1+len(histIDs))
	if currentID != "" {
		out = append(out, currentID)
		seen[currentID] = struct{}{}
	}
	for i := len(histIDs) - 1; i >= 0; i-- {
		id := strings.TrimSpace(histIDs[i])
		if id == "" {
			continue
		}
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			out = append(out, id)
		}
	}
	return out
}
