package grader

import (
	"context"
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// enrichStudentMistakes builds StudentMistakeView[] with strict anti-leak masking
// matching apps/api/src/student.ts enrichStudentMistakes.
func (s *Service) enrichStudentMistakes(
	ctx context.Context,
	studentID string,
	rows []mistakeDBRow,
	metaMap map[string]*MistakeMatchMeta,
) ([]StudentMistakeView, error) {
	if len(rows) == 0 {
		return []StudentMistakeView{}, nil
	}
	var resIDs, qIDs, pqIDs []string
	for _, m := range rows {
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			resIDs = append(resIDs, *m.QuestionResultID)
		}
		if m.QuestionID != nil && *m.QuestionID != "" {
			qIDs = append(qIDs, *m.QuestionID)
		}
		if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
			pqIDs = append(pqIDs, *m.PaperQuestionID)
		}
	}

	qrByID := make(map[string]sqlcgen.QuestionResult)
	subByID := make(map[string]sqlcgen.ListSubmissionsByIDsRow)
	batchByID := make(map[string]sqlcgen.ListBatchesByIDsRow)
	asgnByBatch := make(map[string]sqlcgen.ListAssignmentsByBatchIDsRow)
	asByAsgn := make(map[string]sqlcgen.ListAssignmentSubmissionsByAssignmentAndStudentRow)
	clsByID := make(map[string]sqlcgen.ListClassesByIDsRow)
	enrolledClass := make(map[string]bool)
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsByIDsRow)
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsByIDsRow)

	if uRes := uniqueSortedStrings(resIDs); len(uRes) > 0 {
		qrs, _ := s.q.ListQuestionResultsByIDs(ctx, uRes)
		var subIDs []string
		for _, qr := range qrs {
			qrByID[qr.ID] = qr
			subIDs = append(subIDs, qr.SubmissionID)
			if qr.PaperQuestionID != nil && *qr.PaperQuestionID != "" {
				pqIDs = append(pqIDs, *qr.PaperQuestionID)
			} else if qr.PaperItemID != nil && *qr.PaperItemID != "" {
				pqIDs = append(pqIDs, *qr.PaperItemID)
			}
			if qr.QuestionID != nil && *qr.QuestionID != "" {
				qIDs = append(qIDs, *qr.QuestionID)
			}
		}
		subs, _ := s.q.ListSubmissionsByIDs(ctx, uniqueSortedStrings(subIDs))
		var batchIDs []string
		for _, sub := range subs {
			if derefStr(sub.StudentID) != studentID {
				continue
			}
			subByID[sub.ID] = sub
			batchIDs = append(batchIDs, sub.BatchID)
		}
		uBatch := uniqueSortedStrings(batchIDs)
		if len(uBatch) > 0 {
			batches, _ := s.q.ListBatchesByIDs(ctx, uBatch)
			var memberClassIDs []string
			for _, b := range batches {
				batchByID[b.ID] = b
				if b.ClassID != nil && *b.ClassID != "" {
					memberClassIDs = append(memberClassIDs, *b.ClassID)
				}
			}
			if uMemCls := uniqueSortedStrings(memberClassIDs); len(uMemCls) > 0 && s.q != nil && s.q.DB() != nil {
				if mRows, merr := s.q.DB().Query(ctx,
					`SELECT class_id FROM memberships WHERE student_id = $1 AND class_id = ANY($2::text[])`,
					studentID, uMemCls,
				); merr == nil {
					for mRows.Next() {
						var cid string
						if mRows.Scan(&cid) == nil {
							enrolledClass[cid] = true
						}
					}
					mRows.Close()
				}
			}
			asgns, _ := s.q.ListAssignmentsByBatchIDs(ctx, uBatch)
			var clsIDs, asgnIDs []string
			for _, a := range asgns {
				asgnByBatch[a.BatchID] = a
				clsIDs = append(clsIDs, a.ClassID)
				asgnIDs = append(asgnIDs, a.ID)
			}
			if len(clsIDs) > 0 {
				clsRows, _ := s.q.ListClassesByIDs(ctx, uniqueSortedStrings(clsIDs))
				for _, c := range clsRows {
					clsByID[c.ID] = c
				}
			}
			if len(asgnIDs) > 0 {
				asRows, _ := s.q.ListAssignmentSubmissionsByAssignmentAndStudent(ctx, sqlcgen.ListAssignmentSubmissionsByAssignmentAndStudentParams{
					Column1:   uniqueSortedStrings(asgnIDs),
					StudentID: studentID,
				})
				for _, as := range asRows {
					asByAsgn[as.AssignmentID] = as
				}
			}
		}
	}
	if uPQ := uniqueSortedStrings(pqIDs); len(uPQ) > 0 {
		pqs, _ := s.q.ListPaperQuestionsByIDs(ctx, uPQ)
		for _, pq := range pqs {
			pqByID[pq.ID] = pq
			if pq.QuestionID != "" {
				qIDs = append(qIDs, pq.QuestionID)
			}
		}
	}
	if uQ := uniqueSortedStrings(qIDs); len(uQ) > 0 {
		qs, _ := s.q.ListPoolQuestionsByIDs(ctx, uQ)
		for _, q := range qs {
			poolByID[q.ID] = q
		}
	}

	out := make([]StudentMistakeView, 0, len(rows))
	for _, m := range rows {
		var qr *sqlcgen.QuestionResult
		if m.QuestionResultID != nil {
			if r, ok := qrByID[*m.QuestionResultID]; ok {
				cp := r
				qr = &cp
			}
		}
		var sub *sqlcgen.ListSubmissionsByIDsRow
		if qr != nil {
			if sRow, ok := subByID[qr.SubmissionID]; ok {
				cp := sRow
				sub = &cp
			}
		}
		var batch *sqlcgen.ListBatchesByIDsRow
		if sub != nil {
			if bRow, ok := batchByID[sub.BatchID]; ok {
				cp := bRow
				batch = &cp
			}
		}
		var asgn *sqlcgen.ListAssignmentsByBatchIDsRow
		var myAs *sqlcgen.ListAssignmentSubmissionsByAssignmentAndStudentRow
		var cls *sqlcgen.ListClassesByIDsRow
		if batch != nil {
			if aRow, ok := asgnByBatch[batch.ID]; ok {
				cp := aRow
				asgn = &cp
				if asRow, ok := asByAsgn[aRow.ID]; ok {
					asCp := asRow
					myAs = &asCp
				}
				if cRow, ok := clsByID[aRow.ClassID]; ok {
					cCp := cRow
					cls = &cCp
				}
			}
		}

		pqID := m.PaperQuestionID
		if pqID == nil && qr != nil {
			if qr.PaperQuestionID != nil {
				pqID = qr.PaperQuestionID
			} else {
				pqID = qr.PaperItemID
			}
		}
		var slot *sqlcgen.ListPaperQuestionsByIDsRow
		if pqID != nil && batch != nil {
			if cand, ok := pqByID[*pqID]; ok && cand.OwnerID == batch.OwnerID {
				cp := cand
				slot = &cp
			}
		}
		resolvedQID := m.QuestionID
		if sub != nil && qr != nil && qr.QuestionID != nil && *qr.QuestionID != "" {
			resolvedQID = qr.QuestionID
		} else if resolvedQID == nil && slot != nil && slot.QuestionID != "" {
			qidCopy := slot.QuestionID
			resolvedQID = &qidCopy
		}
		var matchedPQ *sqlcgen.ListPaperQuestionsByIDsRow
		if slot != nil && (resolvedQID == nil || slot.QuestionID == *resolvedQID) {
			matchedPQ = slot
		}
		var poolQ *sqlcgen.ListPoolQuestionsByIDsRow
		if resolvedQID != nil {
			if orig, ok := poolByID[*resolvedQID]; ok && (batch == nil || orig.OwnerID == batch.OwnerID) {
				cp := orig
				poolQ = &cp
			}
		}

		currentMember := true
		if batch != nil {
			if batch.ClassID != nil && *batch.ClassID != "" {
				currentMember = enrolledClass[*batch.ClassID]
			}
			if asgn != nil {
				if batch.ClassID == nil || asgn.ClassID != *batch.ClassID || asgn.OwnerID != batch.OwnerID {
					currentMember = false
				}
			}
		}
		canViewBatch := qr != nil && sub != nil && batch != nil && batch.Published && currentMember &&
			(asgn == nil || (myAs != nil && myAs.State == "returned" && derefStr(myAs.SubmissionID) == sub.ID))
		isOrphan := batch == nil && (m.QuestionResultID != nil || m.PaperQuestionID != nil || m.QuestionID != nil || hasNonEmptyJSONArr(m.HistoryResultIDs))
		showAnswers := !isOrphan
		if batch != nil {
			showAnswers = canViewBatch && batch.ShowAnswers
		}

		unverifiedAI := (matchedPQ != nil && (isUnverifiedAIQuestion(matchedPQ.PoolStatus, matchedPQ.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(matchedPQ.AnalysisLatex, matchedPQ.Parts))) ||
			(poolQ != nil && (isUnverifiedAIQuestion(poolQ.PoolStatus, poolQ.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(poolQ.AnalysisLatex, poolQ.Parts))) ||
			(batch != nil && matchedPQ == nil && poolQ == nil && len(batch.DraftStandard) > 0) ||
			hasUnresolvedAIWarningText(m.AnalysisLatex)

		resolvedAnalysis := ""
		if showAnswers && !unverifiedAI {
			pqAnal := strFromPQ(matchedPQ, func(p *sqlcgen.ListPaperQuestionsByIDsRow) string {
				if isUnverifiedAIQuestion(p.PoolStatus, p.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(p.AnalysisLatex, p.Parts) {
					return ""
				}
				return p.AnalysisLatex
			})
			poolAnal := strFromPool(poolQ, func(p *sqlcgen.ListPoolQuestionsByIDsRow) string {
				if isUnverifiedAIQuestion(p.PoolStatus, p.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(p.AnalysisLatex, p.Parts) {
					return ""
				}
				return p.AnalysisLatex
			})
			if batch != nil && qr != nil {
				resolvedAnalysis = firstNonEmpty(m.AnalysisLatex, pqAnal, poolAnal)
			} else {
				resolvedAnalysis = firstNonEmpty(m.AnalysisLatex, poolAnal)
			}
			if hasUnresolvedAIWarningText(resolvedAnalysis) {
				resolvedAnalysis = ""
			}
		}

		var src *StudentMistakeSource
		if qr != nil && sub != nil && batch != nil {
			var pgPtr *int32
			if qr.Page >= 1 {
				p := qr.Page
				pgPtr = &p
			}
			asgnTitle := batch.Title
			var asgnID, clsID *string
			clsName := ""
			if asgn != nil {
				asgnTitle = asgn.Title
				idCp := asgn.ID
				asgnID = &idCp
			}
			if cls != nil {
				cID := cls.ID
				clsID = &cID
				clsName = cls.Name
			}
			src = &StudentMistakeSource{
				ClassID: clsID, ClassName: clsName, AssignmentID: asgnID, AssignmentTitle: asgnTitle,
				QuestionResultID: qr.ID, QuestionNo: qr.QuestionNo, Page: pgPtr, ShowAnswers: showAnswers,
			}
		}

		rawParts, rawOpts, rawStruct, optLayout, figKind, ansSrc := pickQuestionDisplayMeta(matchedPQ, poolQ)
		corrs := parseCorrectionsJSON(m.Corrections)
		maskOracle := hasNonEmptyJSONArr(rawOpts) || hasNonEmptyJSONArr(rawStruct) ||
			(matchedPQ != nil && (matchedPQ.Kind == "choice" || matchedPQ.Kind == "boolean"))
		if !showAnswers && !maskOracle && len(corrs) > 0 {
			secrets, qKind, hasRubric := s.loadMistakeAnswerMeta(ctx, studentID, m)
			probeView := StudentMistakeView{OptionsJson: rawOpts, StructuredOptions: rawStruct, Parts: rawParts}
			maskOracle = isAntiOracleStudentMistake(probeView, qKind, secrets, hasRubric)
		}
		stuCorrs := make([]StudentCorrectionView, 0, len(corrs))
		for i, c := range corrs {
			aiRev := c.AIReview
			if !showAnswers && aiRev != nil {
				maskedVerdict := aiRev.Verdict
				maskedSuggest := aiRev.SuggestMastered
				if (maskOracle || aiRev.AntiOracle) && maskedVerdict == "correct" {
					maskedVerdict = "partial"
					maskedSuggest = false
				}
				aiRev = &CorrectionAIReview{
					Verdict:         maskedVerdict,
					Summary:         "",
					MissingPoints:   []string{},
					SuggestMastered: maskedSuggest,
					Model:           aiRev.Model,
					CheckedAt:       aiRev.CheckedAt,
				}
			} else if aiRev != nil && aiRev.AntiOracle {
				cp := *aiRev
				cp.AntiOracle = false
				aiRev = &cp
			}
			stuCorrs = append(stuCorrs, StudentCorrectionView{
				Index: i, CreatedAt: c.CreatedAt, Answer: c.Answer, Note: c.Note,
				HasImage: c.ImageKey != nil && *c.ImageKey != "", ImageMime: c.ImageMime, AIReview: aiRev,
			})
		}

		var sliceURL *string
		if canViewBatch && showAnswers && qr != nil {
			sliceURL = BuildAnswerSliceURL(qr.ID, qr.AnswerSliceKey, hasNonEmptyJSONArr(qr.AnswerRegions), qr.AnchorY, FormatISOTime(qr.UpdatedAt))
		}
		figSvg := m.FigureSvg
		hasFigImage := m.FigureImageKey != nil && *m.FigureImageKey != "" && showAnswers && !figurepolicy.VectorOnly(figKind)
		figMode := m.FigureMode
		if !canViewBatch && (qr != nil || isOrphan) {
			rawParts, rawOpts, rawStruct = json.RawMessage("[]"), json.RawMessage("[]"), json.RawMessage("[]")
			resolvedQID, figSvg, hasFigImage, sliceURL, src = nil, nil, false, nil, nil
			optLayout, figKind, ansSrc, figMode = "auto", "none", "none", "auto"
		}
		var mm *MistakeMatchMeta
		if metaMap != nil {
			mm = metaMap[m.ID]
		}
		out = append(out, StudentMistakeView{
			ID: m.ID, QuestionID: resolvedQID, AttemptCount: m.AttemptCount, Title: m.Title,
			StemLatex: m.StemLatex, StudentWrongLatex: m.StudentWrongLatex, AnalysisLatex: resolvedAnalysis,
			FigureSvg: figSvg, HasFigureImage: hasFigImage,
			FigureMode: figMode, Parts: sanitizePartsForStudentJSON(rawParts, showAnswers, unverifiedAI),
			OptionsJson: rawOpts, StructuredOptions: stripStudentFigureKeysJSON(rawStruct), OptionLayout: optLayout,
			FigureKind: figKind, AnswerSource: ansSrc, AnswerSliceURL: sliceURL,
			Favorite: m.Favorite, Mastered: m.Mastered, CorrectionCount: len(corrs),
			Corrected: len(corrs) > 0, Corrections: stuCorrs, Source: src, MatchMeta: mm,
			CreatedAt: FormatISOTime(m.CreatedAt), UpdatedAt: FormatISOTime(m.UpdatedAt),
		})
	}
	return out, nil
}

func pickQuestionDisplayMeta(
	matchedPQ *sqlcgen.ListPaperQuestionsByIDsRow,
	poolQ *sqlcgen.ListPoolQuestionsByIDsRow,
) (json.RawMessage, json.RawMessage, json.RawMessage, string, string, string) {
	parts, opts, structOpts := json.RawMessage("[]"), json.RawMessage("[]"), json.RawMessage("[]")
	optLayout, figKind, ansSrc := "auto", "none", "none"
	if matchedPQ != nil && hasNonEmptyJSONArr(matchedPQ.Parts) {
		parts = nonEmptyJSONArr(matchedPQ.Parts)
	} else if poolQ != nil {
		parts = nonEmptyJSONArr(poolQ.Parts)
	}
	if matchedPQ != nil && hasNonEmptyJSONArr(matchedPQ.OptionsJson) {
		opts = nonEmptyJSONArr(matchedPQ.OptionsJson)
	} else if poolQ != nil {
		opts = nonEmptyJSONArr(poolQ.OptionsJson)
	}
	if matchedPQ != nil && hasNonEmptyJSONArr(matchedPQ.StructuredOptions) {
		structOpts = nonEmptyJSONArr(matchedPQ.StructuredOptions)
	} else if poolQ != nil {
		structOpts = nonEmptyJSONArr(poolQ.StructuredOptions)
	}
	if matchedPQ != nil && matchedPQ.OptionLayout != "auto" {
		optLayout = matchedPQ.OptionLayout
	} else if poolQ != nil {
		optLayout = poolQ.OptionLayout
	}
	if matchedPQ != nil && matchedPQ.FigureKind != "none" {
		figKind = matchedPQ.FigureKind
	} else if poolQ != nil {
		figKind = poolQ.FigureKind
	}
	if matchedPQ != nil && matchedPQ.AnswerSource != "none" {
		ansSrc = matchedPQ.AnswerSource
	} else if poolQ != nil {
		ansSrc = poolQ.AnswerSource
	}
	return parts, opts, structOpts, optLayout, figKind, ansSrc
}

func sanitizePartsForStudentJSON(raw json.RawMessage, showAnswers, suppressUnverifiedAI bool) json.RawMessage {
	if !hasNonEmptyJSONArr(raw) {
		return nonEmptyJSONArr(raw)
	}
	cleaned := stripStudentFigureKeysJSON(raw)
	if showAnswers && !suppressUnverifiedAI {
		return cleaned
	}
	var items []map[string]any
	if err := json.Unmarshal(cleaned, &items); err != nil || len(items) == 0 {
		return json.RawMessage("[]")
	}
	for i := range items {
		items[i]["answerLatex"] = ""
		items[i]["analysisLatex"] = ""
		items[i]["rubric"] = []any{}
		for _, k := range []string{"comment", "aiComment", "feedback", "note", "reason"} {
			delete(items[i], k)
		}
	}
	b, err := MarshalJSONNoEscape(items)
	if err != nil {
		return json.RawMessage("[]")
	}
	return json.RawMessage(b)
}

func strFromPQ(p *sqlcgen.ListPaperQuestionsByIDsRow, fn func(*sqlcgen.ListPaperQuestionsByIDsRow) string) string {
	if p == nil {
		return ""
	}
	return fn(p)
}

func strFromPool(p *sqlcgen.ListPoolQuestionsByIDsRow, fn func(*sqlcgen.ListPoolQuestionsByIDsRow) string) string {
	if p == nil {
		return ""
	}
	return fn(p)
}
