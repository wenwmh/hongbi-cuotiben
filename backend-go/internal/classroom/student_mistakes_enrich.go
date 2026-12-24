package classroom

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

// enrichStudentMistakes joins source batches/assignments/papers and enforces ironclad anti-leak rules:
//   - AnswerSliceURL is only exposed when batch.published && (!asgn || (myAs.state=='returned' && myAs.submissionId==sub.id)).
//   - AnalysisLatex & QuestionPart answers/rubrics are strictly stripped whenever !showAnswers.
func (s *Service) enrichStudentMistakes(
	ctx context.Context,
	studentID string,
	rows []sqlcgen.GetMistakeLiteByIDRow,
	metaByID map[string]*MistakeMatchMeta,
) ([]StudentMistakeView, error) {
	if len(rows) == 0 {
		return []StudentMistakeView{}, nil
	}
	var resIDs, qIDs, pqIDs []string
	for _, m := range rows {
		resIDs = append(resIDs, deref(m.QuestionResultID))
		qIDs = append(qIDs, deref(m.QuestionID))
		pqIDs = append(pqIDs, deref(m.PaperQuestionID))
	}

	qrByID := make(map[string]sqlcgen.ListQuestionResultsBySubmissionRow)
	subByID := make(map[string]sqlcgen.ListSubmissionsByIDsRow)
	batchByID := make(map[string]sqlcgen.ListBatchesByIDsRow)
	asgnByBatchID := make(map[string]sqlcgen.Assignment)
	clsByID := make(map[string]sqlcgen.Class)
	myAsByAsgnID := make(map[string]sqlcgen.AssignmentSubmission)
	paperByID := make(map[string]sqlcgen.ListPapersByIDsRow)
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)

	if uRes := uniqueStrings(resIDs); len(uRes) > 0 {
		rawQRs, err := s.q.ListQuestionResultsByIDs(ctx, uRes)
		if err != nil {
			return nil, err
		}
		conv := make([]sqlcgen.ListQuestionResultsBySubmissionRow, len(rawQRs))
		for i, r := range rawQRs {
			conv[i] = sqlcgen.ListQuestionResultsBySubmissionRow(r)
		}
		qrs, err := withHistoricalIDs(ctx, s.q, conv)
		if err != nil {
			return nil, err
		}
		var subIDs []string
		for _, qr := range qrs {
			qrByID[qr.ID] = qr
			subIDs = append(subIDs, qr.SubmissionID)
			pqIDs = append(pqIDs, firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID)))
			qIDs = append(qIDs, deref(qr.QuestionID))
		}
		if uSubs := uniqueStrings(subIDs); len(uSubs) > 0 {
			subs, sErr := s.q.ListSubmissionsByIDs(ctx, uSubs)
			if sErr != nil {
				return nil, sErr
			}
			var batchIDs []string
			for _, sub := range subs {
				if deref(sub.StudentID) == studentID {
					subByID[sub.ID] = sub
					batchIDs = append(batchIDs, sub.BatchID)
				}
			}
			if uBatches := uniqueStrings(batchIDs); len(uBatches) > 0 {
				batches, bErr := s.q.ListBatchesByIDs(ctx, uBatches)
				if bErr != nil {
					return nil, bErr
				}
				var paperIDs []string
				for _, b := range batches {
					batchByID[b.ID] = b
					paperIDs = append(paperIDs, deref(b.PaperID))
				}
				if up := uniqueStrings(paperIDs); len(up) > 0 {
					papersRows, pErr := s.q.ListPapersByIDs(ctx, up)
					if pErr != nil {
						return nil, pErr
					}
					for _, p := range papersRows {
						paperByID[p.ID] = p
					}
				}
				asgns, aErr := s.q.ListAssignmentsByBatchIDs(ctx, uBatches)
				if aErr != nil {
					return nil, aErr
				}
				var clsIDs, asgnIDs []string
				for _, a := range asgns {
					asgnByBatchID[a.BatchID] = a
					clsIDs = append(clsIDs, a.ClassID)
					asgnIDs = append(asgnIDs, a.ID)
				}
				if uc := uniqueStrings(clsIDs); len(uc) > 0 {
					classes, cErr := s.q.ListClassesByIDs(ctx, uc)
					if cErr != nil {
						return nil, cErr
					}
					for _, c := range classes {
						clsByID[c.ID] = c
					}
				}
				if ua := uniqueStrings(asgnIDs); len(ua) > 0 {
					myAs, mErr := s.q.ListStudentAssignmentSubmissions(ctx, sqlcgen.ListStudentAssignmentSubmissionsParams{
						StudentID: studentID, Column2: ua,
					})
					if mErr != nil {
						return nil, mErr
					}
					for _, as := range myAs {
						myAsByAsgnID[as.AssignmentID] = as
					}
				}
			}
		}
	}

	if upq := uniqueStrings(pqIDs); len(upq) > 0 {
		pqs, pErr := s.q.ListPaperQuestionsLiteByIDs(ctx, upq)
		if pErr != nil {
			return nil, pErr
		}
		for _, pq := range pqs {
			pqByID[pq.ID] = pq
			qIDs = append(qIDs, deref(pq.QuestionID))
		}
	}
	if uq := uniqueStrings(qIDs); len(uq) > 0 {
		pqs, pErr := s.q.ListPoolQuestionsLiteByIDs(ctx, uq)
		if pErr != nil {
			return nil, pErr
		}
		for _, pq := range pqs {
			poolByID[pq.ID] = pq
		}
	}

	out := make([]StudentMistakeView, 0, len(rows))
	for _, m := range rows {
		var qrPtr *sqlcgen.ListQuestionResultsBySubmissionRow
		var subPtr *sqlcgen.ListSubmissionsByIDsRow
		var batchPtr *sqlcgen.ListBatchesByIDsRow
		if m.QuestionResultID != nil {
			if qr, ok := qrByID[*m.QuestionResultID]; ok {
				qrCopy := qr
				qrPtr = &qrCopy
				if sub, sOK := subByID[qr.SubmissionID]; sOK {
					subCopy := sub
					subPtr = &subCopy
					if b, bOK := batchByID[sub.BatchID]; bOK {
						bCopy := b
						batchPtr = &bCopy
					}
				}
			}
		}

		pqID := deref(m.PaperQuestionID)
		if pqID == "" && qrPtr != nil {
			pqID = firstNonEmpty(deref(qrPtr.PaperQuestionID), deref(qrPtr.PaperItemID))
		}
		var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
		if cand, ok := pqByID[pqID]; ok && batchPtr != nil && cand.OwnerID == batchPtr.OwnerID {
			candCopy := cand
			slotPtr = &candCopy
		}
		resQID := ""
		if subPtr != nil && qrPtr != nil {
			resQID = deref(qrPtr.QuestionID)
		}
		if resQID == "" {
			resQID = deref(m.QuestionID)
		}
		if resQID == "" && slotPtr != nil {
			resQID = deref(slotPtr.QuestionID)
		}
		pq := matchingSlot(strPtrOrNil(resQID), slotPtr)
		var poolQ *sqlcgen.ListPoolQuestionsLiteByIDsRow
		if orig, ok := poolByID[resQID]; ok && resQID != "" && (batchPtr == nil || orig.OwnerID == batchPtr.OwnerID) {
			origCopy := orig
			poolQ = &origCopy
		}
		var qrForHist *sqlcgen.ListQuestionResultsBySubmissionRow
		if subPtr != nil {
			qrForHist = qrPtr
		}
		content := historicalMistakeView(m, qrForHist, slotPtr, poolQ)

		var asgnPtr *sqlcgen.Assignment
		var myAsPtr *sqlcgen.AssignmentSubmission
		var clsPtr *sqlcgen.Class
		batchHasFormal := false
		if batchPtr != nil {
			if a, ok := asgnByBatchID[batchPtr.ID]; ok {
				aCopy := a
				asgnPtr = &aCopy
				if myAs, mOK := myAsByAsgnID[a.ID]; mOK {
					myAsCopy := myAs
					myAsPtr = &myAsCopy
				}
				if c, cOK := clsByID[a.ClassID]; cOK {
					cCopy := c
					clsPtr = &cCopy
				}
			}
			if batchPtr.PaperID != nil {
				if p, pOK := paperByID[*batchPtr.PaperID]; pOK {
					batchHasFormal = !isAutoDraftPaper(p.SourceKind, p.SourceFiles)
				}
			}
		}

		canViewBatchRes := qrPtr != nil && subPtr != nil && batchPtr != nil && batchPtr.Published &&
			(asgnPtr == nil || (myAsPtr != nil && myAsPtr.State == "returned" && deref(myAsPtr.SubmissionID) == subPtr.ID))
		isOrphanGraded := batchPtr == nil && (m.QuestionResultID != nil || m.PaperQuestionID != nil || m.QuestionID != nil)
		showAnswers := !isOrphanGraded
		if batchPtr != nil {
			showAnswers = canViewBatchRes && batchPtr.ShowAnswers
		}

		resolvedAnalysis := ""
		if showAnswers {
			var pqAnal, poolAnal, dqAnal string
			if pq != nil {
				pqAnal = pq.AnalysisLatex
			}
			if poolQ != nil {
				poolAnal = poolQ.AnalysisLatex
			}
			if batchPtr != nil && qrPtr != nil {
				if ((pq == nil && pqID == "" && resQID == "") || (!batchHasFormal && pq != nil)) && len(batchPtr.DraftStandard) > 0 {
					if ds := parseDraftStandard(batchPtr.DraftStandard); ds != nil && ds.Status == "ready" {
						nNo := normalizeQuestionNo(qrPtr.QuestionNo)
						for _, dq := range ds.Questions {
							if normalizeQuestionNo(dq.No) == nNo {
								dqAnal = dq.AnalysisLatex
								break
							}
						}
					}
				}
				resolvedAnalysis = firstNonEmpty(content.AnalysisLatex, pqAnal, poolAnal, dqAnal, qrPtr.Comment)
			} else {
				resolvedAnalysis = firstNonEmpty(content.AnalysisLatex, poolAnal)
			}
		}

		var src *StudentMistakeSource
		if qrPtr != nil && subPtr != nil && batchPtr != nil {
			var clsID, asgnID *string
			clsName, asgnTitle := "", batchPtr.Title
			if clsPtr != nil {
				idCopy := clsPtr.ID
				clsID, clsName = &idCopy, clsPtr.Name
			}
			if asgnPtr != nil {
				idCopy := asgnPtr.ID
				asgnID, asgnTitle = &idCopy, asgnPtr.Title
			}
			var pagePtr *int32
			if qrPtr.Page >= 1 {
				p := qrPtr.Page
				pagePtr = &p
			}
			qrIDCopy := qrPtr.ID
			src = &StudentMistakeSource{
				ClassID: clsID, ClassName: clsName, AssignmentID: asgnID,
				AssignmentTitle: asgnTitle, QuestionResultID: &qrIDCopy,
				QuestionNo: qrPtr.QuestionNo, Page: pagePtr, ShowAnswers: showAnswers,
			}
		}

		rawParts, opts, structOpts, optLayout, figKind, ansSrc := pickQuestionDisplayFields(pq, poolQ)
		var sliceURL *string
		if canViewBatchRes && qrPtr != nil {
			sliceURL = buildAnswerSliceURL(*qrPtr)
		}
		rawCorrs := parseCorrections(m.Corrections)
		corrViews := make([]StudentCorrectionView, len(rawCorrs))
		for i, c := range rawCorrs {
			corrViews[i] = StudentCorrectionView{
				Index: i, CreatedAt: c.CreatedAt, Answer: c.Answer, Note: c.Note,
				HasImage: deref(c.ImageKey) != "", ImageMime: c.ImageMime, AiReview: c.AiReview,
			}
		}
		var mm *MistakeMatchMeta
		if metaByID != nil {
			mm = metaByID[m.ID]
		}
		out = append(out, StudentMistakeView{
			ID: m.ID, QuestionID: strPtrOrNil(resQID), AttemptCount: max(int32(1), m.AttemptCount),
			Title: m.Title, StemLatex: content.StemLatex, StudentWrongLatex: m.StudentWrongLatex,
			AnalysisLatex: resolvedAnalysis, FigureSvg: content.FigureSvg,
			HasFigureImage: deref(content.FigureImageKey) != "", FigureMode: content.FigureMode,
			Parts: sanitizePartsForStudent(rawParts, showAnswers), OptionsJson: opts,
			StructuredOptions: structOpts, OptionLayout: optLayout, FigureKind: figKind,
			AnswerSource: ansSrc, AnswerSliceURL: sliceURL, Favorite: m.Favorite, Mastered: m.Mastered,
			CorrectionCount: len(rawCorrs), Corrected: len(rawCorrs) > 0, Corrections: corrViews,
			Source: src, MatchMeta: mm, CreatedAt: formatTime(m.CreatedAt), UpdatedAt: formatTime(m.UpdatedAt),
		})
	}
	return out, nil
}
