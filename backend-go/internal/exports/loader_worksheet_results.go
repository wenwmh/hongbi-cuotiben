package exports

import (
	"context"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

func loadWorksheetFromResults(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	ids []string,
	includeAnswers, includeAnalysis, includeStudentWrong bool,
) ([]ExportQuestion, error) {
	uIDs := uniqueStrings(ids)
	qrs, err := q.ListQuestionResultsByIDs(ctx, uIDs)
	if err != nil {
		return nil, err
	}
	qrByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow, len(qrs))
	var subIDs []string
	for _, r := range qrs {
		qrByID[r.ID] = r
		subIDs = append(subIDs, r.SubmissionID)
	}
	subs, err := q.ListSubmissionsByIDs(ctx, uniqueStrings(subIDs))
	if err != nil {
		return nil, err
	}
	subByID := make(map[string]sqlcgen.ListSubmissionsByIDsRow, len(subs))
	var batchIDs []string
	for _, s := range subs {
		subByID[s.ID] = s
		batchIDs = append(batchIDs, s.BatchID)
	}
	batches, err := q.ListBatchesByIDs(ctx, uniqueStrings(batchIDs))
	if err != nil {
		return nil, err
	}
	batchByID := make(map[string]sqlcgen.ListBatchesByIDsRow, len(batches))
	var paperIDs []string
	for _, b := range batches {
		batchByID[b.ID] = b
		if b.PaperID != nil && *b.PaperID != "" {
			paperIDs = append(paperIDs, *b.PaperID)
		}
	}
	paperByID := make(map[string]sqlcgen.ListPapersByIDsRow)
	if len(paperIDs) > 0 {
		ps, err := q.ListPapersByIDs(ctx, uniqueStrings(paperIDs))
		if err != nil {
			return nil, err
		}
		for _, p := range ps {
			paperByID[p.ID] = p
		}
	}

	type authRow struct {
		r     sqlcgen.ListQuestionResultsByIDsRow
		batch sqlcgen.ListBatchesByIDsRow
	}
	ordered := make([]authRow, 0, len(ids))
	var pqIDs, poolQIDs []string
	ownerSet := make(map[string]struct{})
	for _, id := range ids {
		r, ok := qrByID[id]
		if !ok {
			return nil, errNotFound("记录不存在")
		}
		sub, ok := subByID[r.SubmissionID]
		if !ok {
			return nil, errNotFound("记录不存在")
		}
		batch, ok := batchByID[sub.BatchID]
		if !ok {
			return nil, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, batch.OwnerID); err != nil {
			return nil, err
		}
		if sub.Status != "done" || len(DecodeJSON[[]any](sub.GradingAnomalies)) > 0 ||
			!isSettledExportResult(r.Status, r.Verdict, r.QuestionNo, r.Score, r.ReviewHold, r.Recheck) {
			return nil, errConflict("所选题目包含待复核、异常或未完成记录，请先核清后再导出")
		}
		ownerSet[batch.OwnerID] = struct{}{}
		if slotID := firstNonEmpty(ptrStr(r.PaperQuestionID), ptrStr(r.PaperItemID)); slotID != "" {
			pqIDs = append(pqIDs, slotID)
		}
		if r.QuestionID != nil && *r.QuestionID != "" {
			poolQIDs = append(poolQIDs, *r.QuestionID)
		}
		ordered = append(ordered, authRow{r: r, batch: batch})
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
				poolQIDs = append(poolQIDs, pqs[i].QuestionID)
			}
		}
	}

	mByOwnerQR := make(map[string]sqlcgen.ListMistakesByQuestionResultIDsRow)
	mByOwnerQID := make(map[string]sqlcgen.ListMistakesByQuestionResultIDsRow)
	rawM, err := q.ListMistakesByQuestionResultIDs(ctx, uIDs)
	if err != nil {
		return nil, err
	}
	histLinks := make([]historicalMistakeLink, 0, len(rawM))
	for _, m := range rawM {
		histLinks = append(histLinks, historicalMistakeLink{
			QuestionResultID: ptrStr(m.QuestionResultID),
			QuestionID:       ptrStr(m.QuestionID),
		})
		if _, ok := ownerSet[m.OwnerID]; !ok {
			continue
		}
		if m.QuestionID != nil && *m.QuestionID != "" {
			poolQIDs = append(poolQIDs, *m.QuestionID)
			qk := m.OwnerID + "::" + *m.QuestionID
			if _, exists := mByOwnerQID[qk]; !exists {
				mByOwnerQID[qk] = m
			}
		}
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			k := m.OwnerID + "::" + *m.QuestionResultID
			if _, exists := mByOwnerQR[k]; !exists {
				mByOwnerQR[k] = m
			}
		}
		for _, hid := range DecodeJSON[[]string](m.HistoryResultIds) {
			k := m.OwnerID + "::" + hid
			if _, exists := mByOwnerQR[k]; !exists {
				mByOwnerQR[k] = m
			}
		}
	}
	histIDMap := buildHistoricalResultIDMap(histLinks)

	if uQIDs := uniqueStrings(poolQIDs); len(uQIDs) > 0 {
		qMistakes, err := q.ListMistakesByQuestionIDs(ctx, uQIDs)
		if err != nil {
			return nil, err
		}
		for _, m := range qMistakes {
			if _, ok := ownerSet[m.OwnerID]; !ok {
				continue
			}
			if m.QuestionID != nil && *m.QuestionID != "" {
				qk := m.OwnerID + "::" + *m.QuestionID
				if _, exists := mByOwnerQID[qk]; !exists {
					mByOwnerQID[qk] = sqlcgen.ListMistakesByQuestionResultIDsRow(m)
				}
			}
		}
	}

	poolByID := make(map[string]*sqlcgen.ListQuestionsByIDsRow)
	if len(poolQIDs) > 0 {
		qs, err := q.ListQuestionsByIDs(ctx, uniqueStrings(poolQIDs))
		if err != nil {
			return nil, err
		}
		for i := range qs {
			poolByID[qs[i].ID] = &qs[i]
		}
	}

	out := make([]ExportQuestion, 0, len(ordered))
	for idx, item := range ordered {
		r, batch := item.r, item.batch
		qrQID := ptrStr(r.QuestionID)
		slotCleared := false
		if qrQID == "" {
			if hs, ok := histIDMap[r.ID]; ok {
				if hs.Conflict {
					slotCleared = true
				} else {
					qrQID = hs.QuestionID
				}
			}
		}
		slotID := ""
		if !slotCleared {
			slotID = firstNonEmpty(ptrStr(r.PaperQuestionID), ptrStr(r.PaperItemID))
		}
		var ownedSlot *sqlcgen.ListPaperQuestionsByIDsRow
		if cand := pqByID[slotID]; cand != nil && cand.OwnerID == batch.OwnerID {
			ownedSlot = cand
		}
		stored, hasStored := mByOwnerQR[batch.OwnerID+"::"+r.ID]
		storedQID := ""
		if hasStored && !slotCleared {
			storedQID = ptrStr(stored.QuestionID)
		}
		slotQID := ""
		if ownedSlot != nil {
			slotQID = ownedSlot.QuestionID
		}
		resolvedQID := firstNonEmpty(qrQID, storedQID, slotQID)
		safePQ := matchingPaperSlot(resolvedQID, ownedSlot)
		var safePool *sqlcgen.ListQuestionsByIDsRow
		if cand := poolByID[resolvedQID]; cand != nil && cand.OwnerID == batch.OwnerID {
			safePool = cand
		}
		hasFormal := false
		if batch.PaperID != nil && *batch.PaperID != "" {
			if bp, ok := paperByID[*batch.PaperID]; ok && !isAutoDraftPaperRow(bp.SourceKind, bp.SourceFiles) {
				hasFormal = true
			}
		}
		var dq *DraftStandardQuestion
		draftConfirmed := false
		if !hasFormal && !slotCleared && ((resolvedQID == "" && slotID == "") || safePQ != nil) {
			ds := DecodeJSON[DraftStandard](batch.DraftStandard)
			normNo := NormalizeQuestionNo(r.QuestionNo)
			for i := range ds.Questions {
				if NormalizeQuestionNo(ds.Questions[i].No) == normNo {
					dq = &ds.Questions[i]
					draftConfirmed = ds.Status == "ready" && dq.TeacherConfirmed && !hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)
					break
				}
			}
		}
		mStem, mAna, mSVG, mKey, mMode := "", "", "", "", "auto"
		if !slotCleared && hasStored && (resolvedQID == "" || ptrStr(stored.QuestionID) == resolvedQID) {
			mStem, mAna, mSVG, mKey, mMode = stored.StemLatex, stored.AnalysisLatex, ptrStr(stored.FigureSvg), ptrStr(stored.FigureImageKey), stored.FigureMode
		} else if !slotCleared && resolvedQID != "" {
			if lm, ok := mByOwnerQID[batch.OwnerID+"::"+resolvedQID]; ok {
				mStem, mAna, mSVG, mKey, mMode = lm.StemLatex, lm.AnalysisLatex, ptrStr(lm.FigureSvg), ptrStr(lm.FigureImageKey), lm.FigureMode
			}
		}
		fallbackStem := firstNonEmpty(mStem, ptrStr(r.WrongExcerptLatex))
		eq := buildQuestionFromSources(
			fmt.Sprintf("qr:%s:%d", r.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			safePQ, safePool, fallbackStem, mAna, mSVG, mKey, mMode,
			dq, r.MaxScore, includeAnswers, includeAnalysis, false,
		)
		unverifiedAI := isUnverifiedExportPaperSlot(safePQ) ||
			isUnverifiedExportPoolQuestion(safePool) ||
			(safePQ == nil && safePool == nil && ((dq != nil && !draftConfirmed) || (dq == nil && isNonNullJSON(batch.DraftStandard)))) ||
			(dq != nil && !hasFormal && !draftConfirmed && (safePQ == nil || safePQ.PoolStatus != "verified") && (safePool == nil || safePool.PoolStatus != "verified")) ||
			(dq != nil && hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)) ||
			hasUnresolvedExportAnalysisTextWarning(mAna)
		if unverifiedAI || hasUnresolvedExportAnalysisTextWarning(eq.AnalysisLatex) || hasUnresolvedExportPartsWarning(eq.Parts) {
			stripUnverifiedStudentAnswers(&eq)
		}
		// Strictly take student wrong answer from THIS submission's QuestionResult (never cross-student)
		if includeStudentWrong && isWrongExportVerdict(r.Verdict) && strings.TrimSpace(r.StudentAnswerLatex) != "" {
			eq.StudentRecord = &StudentWrongRecord{
				StudentAnswerLatex: strings.TrimSpace(r.StudentAnswerLatex),
			}
		}
		out = append(out, eq)
	}
	return out, nil
}
