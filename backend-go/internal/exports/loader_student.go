package exports

import (
	"context"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

// StudentMistakeExportRequest supports both POST JSON body and GET query filters.
type StudentMistakeExportRequest struct {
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
	rows, err := fetchStudentMistakeRows(ctx, q, actor, req)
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
	asgnByBatch := make(map[string]sqlcgen.ListAssignmentsByBatchIDsRow)
	myAsByAsgn := make(map[string]sqlcgen.ListAssignmentSubmissionsByStudentRow)
	if len(batchIDs) > 0 {
		uBatches := uniqueStrings(batchIDs)
		batches, err := q.ListBatchesByIDs(ctx, uBatches)
		if err != nil {
			return nil, err
		}
		for _, b := range batches {
			batchByID[b.ID] = b
		}
		asgns, err := q.ListAssignmentsByBatchIDs(ctx, uBatches)
		if err != nil {
			return nil, err
		}
		var asgnIDs []string
		for _, a := range asgns {
			asgnByBatch[a.BatchID] = a
			asgnIDs = append(asgnIDs, a.ID)
		}
		if len(asgnIDs) > 0 {
			asSubs, err := q.ListAssignmentSubmissionsByStudent(ctx, sqlcgen.ListAssignmentSubmissionsByStudentParams{
				StudentID: actor.ID,
				Column2:   uniqueStrings(asgnIDs),
			})
			if err != nil {
				return nil, err
			}
			for _, as := range asSubs {
				myAsByAsgn[as.AssignmentID] = as
			}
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
			if pqs[i].QuestionID != nil && *pqs[i].QuestionID != "" {
				qIDs = append(qIDs, *pqs[i].QuestionID)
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

	isSubVisible := func(sub sqlcgen.ListSubmissionsByIDsRow, batch sqlcgen.ListBatchesByIDsRow) bool {
		if !batch.Published {
			return false
		}
		if asgn, hasAsgn := asgnByBatch[batch.ID]; hasAsgn {
			myAs, ok := myAsByAsgn[asgn.ID]
			return ok && myAs.State == "returned" && ptrStr(myAs.SubmissionID) == sub.ID
		}
		return true
	}

	items := make([]ExportQuestion, 0, len(rows))
	for idx, m := range rows {
		orderedCands := orderedResultCandidates(ptrStr(m.QuestionResultID), histByMistake[idx])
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
			if isSubVisible(sub, batch) {
				qrCopy, bCopy := qr, batch
				visQR, visBatch = &qrCopy, &bCopy
				break
			}
		}

		canViewBatchResult := visQR != nil && visBatch != nil
		isOrphanGraded := !canViewBatchResult && hasAnyGradedRef
		allowAnswers := false
		if canViewBatchResult {
			allowAnswers = visBatch.ShowAnswers
		} else {
			allowAnswers = !isOrphanGraded
		}
		effectiveAnswers := wantAnswers && allowAnswers
		effectiveAnalysis := wantAnalysis && effectiveAnswers

		var safePQ *sqlcgen.ListPaperQuestionsByIDsRow
		var safePool *sqlcgen.ListQuestionsByIDsRow
		mStem, mAna, mSVG, mImgKey, mMode := m.StemLatex, m.AnalysisLatex, ptrStr(m.FigureSvg), ptrStr(m.FigureImageKey), m.FigureMode
		mistakeFirst := true

		if canViewBatchResult {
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
			if conflictCleared {
				mistakeFirst = false
			}
			if fellBackToHistory {
				// Prevent a withdrawn newer attempt's crop stored on m.FigureImageKey from leaking.
				mImgKey = ""
				mistakeFirst = false
			}
		} else if !isOrphanGraded {
			// Pure student self-created personal mistake (never linked to any teacher batch/paper/question).
			mistakeFirst = true
		} else {
			// Unpublished, unreturned, withdrawn, or deleted-batch graded mistake: fail-closed on ALL media & answers.
			mImgKey = ""
			mSVG = ""
			mAna = ""
			safePQ = nil
			safePool = nil
		}

		if !effectiveAnalysis {
			mAna = ""
		}
		eq := buildQuestionFromSources(
			fmt.Sprintf("sm:%s:%d", m.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			safePQ, safePool, mStem, mAna, mSVG, mImgKey, mMode,
			nil, 5, effectiveAnswers, effectiveAnalysis, mistakeFirst,
		)
		if !canViewBatchResult && isOrphanGraded {
			stripAllQuestionRasterAndUnreleasedMedia(&eq, true)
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
		for _, id := range req.MistakeIDs {
			m, ok := byID[id]
			if !ok {
				return nil, errNotFound("记录不存在")
			}
			if m.OwnerID != actor.ID {
				return nil, errForbidden("没有权限")
			}
			rows = append(rows, m)
		}
	} else {
		all, err := q.ListStudentMistakesByOwner(ctx, actor.ID)
		if err != nil {
			return nil, err
		}
		for _, r := range all {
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
			if len(rows) >= maxWorksheetIDs {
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
