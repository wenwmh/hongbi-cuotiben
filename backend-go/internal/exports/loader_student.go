package exports

import (
	"context"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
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
// and batch.show_answers anti-leakage invariants.
func LoadStudentMistakesDocument(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor httpx.Actor,
	req StudentMistakeExportRequest,
	wantAnswers, wantAnalysis, wantWrong bool,
) (*ExportDocument, error) {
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
				return nil, httpx.ErrNotFound("记录不存在")
			}
			if m.OwnerID != actor.ID {
				return nil, httpx.ErrForbidden("没有权限")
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
				hasCorr := len(corrs) > 0
				if hasCorr != *req.Corrected {
					continue
				}
			}
			rows = append(rows, sqlcgen.ListMistakesByIDsRow(r))
		}
	}
	if len(rows) == 0 {
		return nil, httpx.ErrConflict("暂无可导出的错题记录")
	}

	var qrIDs, pqIDs, qIDs []string
	for _, m := range rows {
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			qrIDs = append(qrIDs, *m.QuestionResultID)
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
			}
		}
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

	items := make([]ExportQuestion, 0, len(rows))
	for idx, m := range rows {
		var qr *sqlcgen.ListQuestionResultsByIDsRow
		if m.QuestionResultID != nil {
			if r, ok := qrByID[*m.QuestionResultID]; ok {
				qr = &r
			}
		}
		var sub *sqlcgen.ListSubmissionsByIDsRow
		var batch *sqlcgen.ListBatchesByIDsRow
		if qr != nil {
			if s, ok := subByID[qr.SubmissionID]; ok {
				sub = &s
				if b, ok := batchByID[s.BatchID]; ok {
					batch = &b
				}
			}
		}

		// Strict anti-leakage gate matching apps/api/src/student.ts:241-251
		canViewBatchResult := false
		if qr != nil && sub != nil && batch != nil && batch.Published {
			if asgn, hasAsgn := asgnByBatch[batch.ID]; hasAsgn {
				if myAs, ok := myAsByAsgn[asgn.ID]; ok && myAs.State == "returned" && ptrStr(myAs.SubmissionID) == sub.ID {
					canViewBatchResult = true
				}
			} else {
				canViewBatchResult = true
			}
		}

		isOrphanGraded := batch == nil && (ptrStr(m.QuestionResultID) != "" || ptrStr(m.PaperQuestionID) != "" || ptrStr(m.QuestionID) != "")
		allowAnswers := false
		if batch != nil {
			allowAnswers = canViewBatchResult && batch.ShowAnswers
		} else {
			allowAnswers = !isOrphanGraded
		}
		effectiveAnswers := wantAnswers && allowAnswers
		effectiveAnalysis := wantAnalysis && effectiveAnswers

		// Resolve question content safely
		var safePQ *sqlcgen.ListPaperQuestionsByIDsRow
		var safePool *sqlcgen.ListQuestionsByIDsRow
		if batch != nil {
			slotID := firstNonEmpty(ptrStr(m.PaperQuestionID), ptrStr(qr.PaperQuestionID), ptrStr(qr.PaperItemID))
			if cand := pqByID[slotID]; cand != nil && cand.OwnerID == batch.OwnerID {
				safePQ = cand
			}
			resolvedQID := firstNonEmpty(ptrStr(qr.QuestionID), ptrStr(m.QuestionID))
			if resolvedQID == "" && safePQ != nil {
				resolvedQID = ptrStr(safePQ.QuestionID)
			}
			safePQ = matchingPaperSlot(resolvedQID, safePQ)
			if cand := poolByID[resolvedQID]; cand != nil && cand.OwnerID == batch.OwnerID {
				safePool = cand
			}
		} else if !isOrphanGraded && m.QuestionID != nil {
			if cand := poolByID[*m.QuestionID]; cand != nil && cand.OwnerID == actor.ID {
				safePool = cand
			}
		}

		mImgKey := ptrStr(m.FigureImageKey)
		if batch != nil && !canViewBatchResult {
			// Never leak unreturned/unpublished batch crop images
			mImgKey = ""
			if safePQ != nil {
				cp := *safePQ
				cp.FigureImageKey = nil
				safePQ = &cp
			}
			if safePool != nil {
				cp := *safePool
				cp.FigureImageKey = nil
				safePool = &cp
			}
		}

		mAna := ""
		if effectiveAnalysis {
			mAna = m.AnalysisLatex
		}
		eq := buildQuestionFromSources(
			fmt.Sprintf("sm:%s:%d", m.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			safePQ, safePool, m.StemLatex, mAna, ptrStr(m.FigureSvg), mImgKey, m.FigureMode,
			nil, 5, effectiveAnswers, effectiveAnalysis,
		)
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
