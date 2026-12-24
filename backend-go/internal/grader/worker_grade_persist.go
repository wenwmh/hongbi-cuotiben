package grader

import (
	"context"
	"errors"
	"sort"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type persistGradeInput struct {
	subID              string
	batchID            string
	procToken          string
	startedWithFormal  bool
	initPaperID        *string
	initStandards      []StandardItem
	merged             map[string]GradedQuestion
	recheckByNorm      map[string]recheckEntry
	recheckMetasByNorm map[string][]*AIMeta
	croppedByNorm      map[string]string
	sliceKeyByNorm     map[string]string
	docPageIDByPage    map[int]string
	answerSheetNotice  *string
}

type persistGradeOutput struct {
	Submission            sqlcgen.UpdateSubmissionTotalsRow
	OldExportKey          *string
	OldExportDetailedKey  *string
	RetiredFigureKeys     []string
	RetiredCorrectionKeys []string
	RetiredSliceKeys      []string
	UsedCroppedKeys       map[string]bool
	UsedSliceKeys         map[string]bool
}

func (w *GradeSubmissionWorker) persistGradedSubmissionTx(ctx context.Context, in persistGradeInput) (*persistGradeOutput, error) {
	deps := w.Deps
	autoLocalEmbed := shouldAutoLocalEmbed(ctx, sqlcgen.New(deps.Pool), in.batchID)

	tx, err := deps.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)

	// Strict 13-table topological lock order:
	// batches -> papers -> questions(asc) -> submissions -> assignment_submissions -> question_results -> users -> mistakes
	b, err := q.LockBatchByID(ctx, in.batchID)
	if err != nil {
		return nil, nil
	}
	var lockedPaper *sqlcgen.LockPaperByIDRow
	if b.PaperID != nil && *b.PaperID != "" {
		if lp, perr := q.LockPaperByID(ctx, *b.PaperID); perr == nil {
			lockedPaper = &lp
			if IsAutoDraftPaper(lp.SourceKind, lp.SourceFiles) {
				if pqs, qerr := q.ListPaperQuestionsByPaperID(ctx, lp.ID); qerr == nil {
					var qids []string
					for _, pq := range pqs {
						if pq.QuestionID != nil && *pq.QuestionID != "" {
							qids = append(qids, *pq.QuestionID)
						}
					}
					sort.Strings(qids)
					for _, qid := range uniqueStrings(qids) {
						_, _ = q.LockQuestionByID(ctx, qid)
					}
				}
			}
		}
	}
	s, err := q.LockSubmissionByID(ctx, in.subID)
	if err != nil || s.Status != "grading" || derefStr(s.ProcessingToken) != in.procToken {
		return nil, nil
	}
	subIDCopy := s.ID
	linkedAs, asErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &subIDCopy)
	hasLinkedAs := asErr == nil
	if hasLinkedAs {
		_, _ = q.LockAssignmentSubmissionByID(ctx, linkedAs.ID)
	}

	liveHasFormal := lockedPaper != nil && !IsAutoDraftPaper(lockedPaper.SourceKind, lockedPaper.SourceFiles)
	var formalPQs []sqlcgen.ListPaperQuestionsByPaperIDRow
	if liveHasFormal {
		formalPQs, err = q.ListPaperQuestionsByPaperID(ctx, lockedPaper.ID)
		if err != nil {
			return nil, err
		}
	}
	activeStandards := buildActiveStandards(liveHasFormal, formalPQs, ParseDraftStandard(b.DraftStandard))
	var initPID, livePID *string
	if in.startedWithFormal {
		initPID = in.initPaperID
	}
	if liveHasFormal {
		livePID = b.PaperID
	}
	if in.startedWithFormal != liveHasFormal ||
		(in.startedWithFormal && derefStr(in.initPaperID) != derefStr(b.PaperID)) ||
		standardsListSignature(initPID, in.initStandards) != standardsListSignature(livePID, activeStandards) {
		return nil, errors.New("评分标准在批改期间发生变化，本次结果未采纳，请按最新标准重新批改")
	}

	rows := ReconcileGrades(in.merged, activeStandards)
	pqByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(formalPQs))
	for _, pq := range formalPQs {
		pqByNorm[NormalizeQuestionNo(pq.No)] = pq
	}

	// Auto draft paper creation for free-grading batches
	if !liveHasFormal && len(rows) > 0 {
		pqByNorm, err = ensureAutoDraftPaperTx(ctx, q, b, lockedPaper, rows, in.answerSheetNotice != nil, autoLocalEmbed)
		if err != nil {
			return nil, err
		}
	}

	prevRows, err := q.ListQuestionResultsBySubmissionID(ctx, s.ID)
	if err != nil {
		return nil, err
	}
	prevByNorm := make(map[string]sqlcgen.ListQuestionResultsBySubmissionIDRow, len(prevRows))
	prevResultIDs := make([]string, 0, len(prevRows))
	for _, pr := range prevRows {
		prevByNorm[NormalizeQuestionNo(pr.QuestionNo)] = pr
		prevResultIDs = append(prevResultIDs, pr.ID)
	}
	// Pre-lock existing teacher mistakes in COLLATE "C" ASC order
	if len(prevResultIDs) > 0 {
		if ms, merr := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: b.OwnerID, Column2: prevResultIDs,
		}); merr == nil {
			var mids []string
			for _, m := range ms {
				mids = append(mids, m.ID)
			}
			sort.Strings(mids)
			for _, mid := range uniqueStrings(mids) {
				_, _ = q.LockMistakeByID(ctx, mid)
			}
		}
	}

	activeStdByNorm := make(map[string]*StandardItem, len(activeStandards))
	for i := range activeStandards {
		activeStdByNorm[NormalizeQuestionNo(activeStandards[i].No)] = &activeStandards[i]
	}

	out := &persistGradeOutput{
		UsedCroppedKeys: make(map[string]bool),
		UsedSliceKeys:   make(map[string]bool),
	}
	var mistakeIDsToIndex []string
	stamp := NextMonotonicTime()

	for orderIdx, row := range rows {
		key := NormalizeQuestionNo(row.QuestionNo)
		var slotPtr *sqlcgen.ListPaperQuestionsByPaperIDRow
		if pq, ok := pqByNorm[key]; ok {
			cp := pq
			slotPtr = &cp
		}
		old, hasOld := prevByNorm[key]
		delete(prevByNorm, key)

		var validRecheck *QuestionRecheck
		if rcEntry, ok := in.recheckByNorm[key]; ok && b.RecheckMode == "smart" {
			liveSig := standardSignature(livePID, activeStdByNorm[key])
			if rcEntry.StdSig == liveSig && SameScore(rcEntry.Recheck.MaxScore, row.MaxScore) {
				validRecheck = rcEntry.Recheck
			}
		}
		nextStatus := row.Status
		if validRecheck != nil && validRecheck.Status == "pending" {
			nextStatus = "needs_review"
		}
		combinedMeta := attachRecheckMetas(row.AIMeta, in.recheckMetasByNorm[key], s.ID, key)
		if row.PositionWarning != "" && combinedMeta != nil && combinedMeta.PositionWarning == "" {
			cp := *combinedMeta
			cp.PositionWarning = TruncateRunes(row.PositionWarning, 400)
			combinedMeta = &cp
		}
		persistSlice := ShouldPersistAnswerSlice(row.Verdict, nextStatus, ExtractResultPositionWarning(row) != "", false)
		var nextSliceKey *string
		if persistSlice {
			if sk, ok := in.sliceKeyByNorm[key]; ok {
				cp := sk
				nextSliceKey = &cp
				out.UsedSliceKeys[sk] = true
			}
		}
		if hasOld && old.AnswerSliceKey != nil && *old.AnswerSliceKey != derefStr(nextSliceKey) {
			out.RetiredSliceKeys = append(out.RetiredSliceKeys, *old.AnswerSliceKey)
		}

		resID := uuid.NewString()
		resUpdated := stamp
		if hasOld {
			resID = old.ID
			resUpdated = NextMonotonicTime(old.UpdatedAt)
		}
		var pqID, qID, piID *string
		if slotPtr != nil {
			idCopy := slotPtr.ID
			pqID = &idCopy
			qID = slotPtr.QuestionID
			if _, err := q.GetPaperItemByID(ctx, slotPtr.ID); err == nil {
				piCopy := slotPtr.ID
				piID = &piCopy
			}
		}
		var aiMetaBytes, recheckBytes []byte
		if combinedMeta != nil {
			aiMetaBytes = mustMarshalNoEscape(SanitizeAIMeta(combinedMeta))
		}
		if validRecheck != nil {
			recheckBytes = mustMarshalNoEscape(validRecheck)
		}
		upserted, err := q.UpsertQuestionResult(ctx, sqlcgen.UpsertQuestionResultParams{
			ID: resID, SubmissionID: s.ID, PaperQuestionID: pqID, QuestionID: qID, PaperItemID: piID,
			OrderIndex: int32(orderIdx), QuestionNo: row.QuestionNo, Page: int32(max(1, row.Page)),
			Pages: mustMarshalNoEscape(nonNilInts(row.Pages)), AnchorY: row.AnchorY, Verdict: row.Verdict,
			Score: row.Score, MaxScore: row.MaxScore, Status: nextStatus, StudentAnswerLatex: row.StudentAnswerLatex,
			SelectedOption: row.SelectedOption, AnswerRegions: mustMarshalNoEscape(nonNilRegions(row.AnswerRegions)),
			AnswerSliceKey: nextSliceKey, PartResults: mustMarshalNoEscape(nonNilParts(row.PartResults)),
			Comment: row.Comment, WrongExcerptLatex: row.WrongExcerptLatex,
			StudentSteps: mustMarshalNoEscape(nonNilStrings(row.StudentSteps)),
			StepScores:   mustMarshalNoEscape(nonNilStepScores(row.StepScores)), StepScoresOverridden: false,
			ErrorTag: row.ErrorTag, TeacherOverridden: false, AiMeta: aiMetaBytes, RegradeOptions: nil,
			Recheck: recheckBytes, UpdatedAt: resUpdated,
		})
		if err != nil {
			return nil, err
		}
		_ = ReplaceAnswerSpatialRegionsTx(ctx, q, upserted.ID, in.docPageIDByPage, row.AnswerRegions, nextSliceKey, stamp)

		var croppedKey *string
		if !liveHasFormal {
			if ck, ok := in.croppedByNorm[key]; ok {
				cp := ck
				croppedKey = &cp
			}
		}
		syncOut, err := SyncMistakeTx(ctx, q, b.OwnerID, upserted, slotPtr, autoLocalEmbed, croppedKey, false)
		if err != nil {
			return nil, err
		}
		out.RetiredFigureKeys = append(out.RetiredFigureKeys, syncOut.RetiredFigureKeys...)
		out.RetiredCorrectionKeys = append(out.RetiredCorrectionKeys, syncOut.RetiredCorrectionKeys...)
		if croppedKey != nil && syncOut.FigureImageKey != nil && *syncOut.FigureImageKey == *croppedKey {
			out.UsedCroppedKeys[*croppedKey] = true
		}
		if syncOut.MistakeID != "" {
			mistakeIDsToIndex = append(mistakeIDsToIndex, syncOut.MistakeID)
		}
	}

	for _, old := range prevByNorm {
		if old.AnswerSliceKey != nil && *old.AnswerSliceKey != "" {
			out.RetiredSliceKeys = append(out.RetiredSliceKeys, *old.AnswerSliceKey)
		}
		fakeCorrect := sqlcgen.UpsertQuestionResultRow(old)
		fakeCorrect.Verdict = "correct"
		syncOut, _ := SyncMistakeTx(ctx, q, b.OwnerID, fakeCorrect, nil, autoLocalEmbed, nil, false)
		if syncOut != nil {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, syncOut.RetiredFigureKeys...)
			out.RetiredCorrectionKeys = append(out.RetiredCorrectionKeys, syncOut.RetiredCorrectionKeys...)
		}
		if err := q.DeleteQuestionResultByID(ctx, old.ID); err != nil {
			return nil, err
		}
	}

	var warnPtr *string
	if !liveHasFormal {
		warnPtr = in.answerSheetNotice
	}
	subSaved, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, q, s, "done", "批改完成", nil, warnPtr)
	if err != nil {
		return nil, err
	}
	out.Submission, out.OldExportKey, out.OldExportDetailedKey = subSaved, oldExp, oldExpDet

	if hasLinkedAs && linkedAs.State == "grading" {
		if err := q.UpdateAssignmentSubmissionGraded(ctx, sqlcgen.UpdateAssignmentSubmissionGradedParams{
			ID: linkedAs.ID, UpdatedAt: NextMonotonicTime(linkedAs.UpdatedAt),
		}); err != nil {
			return nil, err
		}
	}
	if len(mistakeIDsToIndex) > 0 && deps.RiverClient != nil {
		_, _ = deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
			MistakeIDs: uniqueStrings(mistakeIDsToIndex), OwnerID: b.OwnerID,
		}, nil)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
