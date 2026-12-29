package grader

import (
	"context"
	"errors"
	"sort"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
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
	recheckAuditByNorm map[string]RecheckAuditRecord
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

type deferredMistakeSync struct {
	upserted   sqlcgen.QuestionResult
	slotPtr    *sqlcgen.ListPaperQuestionsByPaperIDRow
	croppedKey *string
}

func (w *GradeSubmissionWorker) persistGradedSubmissionTx(ctx context.Context, in persistGradeInput) (*persistGradeOutput, error) {
	deps := w.Deps
	autoLocalEmbed := shouldAutoLocalEmbed(ctx, deps, in.batchID)

	var out *persistGradeOutput
	err := runTxWithLockRetry(ctx, deps.Pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		out = nil
		// Strict 13-table topological lock order:
		// #2 batches -> #3 papers -> #4 questions(asc) -> #7 submissions -> #8 assignment_submissions
		// -> #9 question_results(asc) -> #12 users -> #13 mistakes(asc)
		b, err := q.LockBatchByID(ctx, in.batchID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		var lockedPaper *sqlcgen.Paper
		if b.PaperID != nil && *b.PaperID != "" {
			lp, perr := q.LockPaperByID(ctx, *b.PaperID)
			if perr != nil && !db.IsNotFound(perr) {
				return perr
			}
			if perr == nil {
				lockedPaper = &lp
				if IsAutoDraftPaper(lp.SourceKind, lp.SourceFiles) {
					pqs, qerr := q.ListPaperQuestionsByPaperID(ctx, lp.ID)
					if qerr != nil {
						return qerr
					}
					var qids []string
					for _, pq := range pqs {
						if pq.QuestionID != "" {
							qids = append(qids, pq.QuestionID)
						}
					}
					sort.Strings(qids)
					for _, qid := range uniqueStrings(qids) {
						if _, lerr := q.LockQuestionByID(ctx, qid); lerr != nil && !db.IsNotFound(lerr) {
							return lerr
						}
					}
				}
			}
		}
		s, err := q.LockSubmissionByID(ctx, in.subID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if s.Status != "grading" || derefStr(s.ProcessingToken) != in.procToken {
			return nil
		}
		subIDCopy := s.ID
		linkedAs, asErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &subIDCopy)
		if asErr != nil && !db.IsNotFound(asErr) {
			return asErr
		}
		hasLinkedAs := asErr == nil
		if hasLinkedAs {
			if _, lerr := q.LockAssignmentSubmissionByID(ctx, linkedAs.ID); lerr != nil && !db.IsNotFound(lerr) {
				return lerr
			}
		}

		liveHasFormal := lockedPaper != nil && !IsAutoDraftPaper(lockedPaper.SourceKind, lockedPaper.SourceFiles)
		var formalPQs []sqlcgen.ListPaperQuestionsByPaperIDRow
		if liveHasFormal {
			formalPQs, err = q.ListPaperQuestionsByPaperID(ctx, lockedPaper.ID)
			if err != nil {
				return err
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
			return errors.New("评分标准在批改期间发生变化，本次结果未采纳，请按最新标准重新批改")
		}

		submitted := make(map[int]bool, s.PageCount)
		for page := range in.docPageIDByPage {
			submitted[page] = true
		}
		if len(submitted) == 0 {
			for page := 1; page <= int(s.PageCount); page++ {
				submitted[page] = true
			}
		}
		// Page hints are for omissions only and must not alter recheck signatures.
		located := activeStandards
		for _, std := range activeStandards {
			if _, found := in.merged[NormalizeQuestionNo(std.No)]; found || in.answerSheetNotice != nil {
				continue
			}
			located = append([]StandardItem(nil), activeStandards...)
			if err := loadStandardPages(ctx, tx, b, liveHasFormal, located); err != nil {
				return err
			}
			break
		}
		rows, anomalies := reconcileOnPages(in.merged, located, liveHasFormal, submitted)

		// Phase 1 (Table #9 question_results, COLLATE "C" ASC): lock ALL existing rows BEFORE
		// touching Table #10 paper_items (ensureAutoDraftPaperTx), Table #11 users, or Table #12 mistakes!
		prevRows, err := q.LockQuestionResultsBySubmissionID(ctx, s.ID)
		if err != nil {
			return err
		}

		pqByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(formalPQs))
		for _, pq := range formalPQs {
			pqByNorm[NormalizeQuestionNo(pq.No)] = pq
		}
		if !liveHasFormal && len(rows) > 0 {
			pqByNorm, err = ensureAutoDraftPaperTx(ctx, q, b, lockedPaper, rows, in.answerSheetNotice != nil, autoLocalEmbed)
			if err != nil {
				return err
			}
		}
		prevByNorm := make(map[string]sqlcgen.QuestionResult, len(prevRows))
		prevResultIDs := make([]string, 0, len(prevRows))
		for _, pr := range prevRows {
			prevByNorm[NormalizeQuestionNo(pr.QuestionNo)] = pr
			prevResultIDs = append(prevResultIDs, pr.ID)
		}

		activeStdByNorm := make(map[string]*StandardItem, len(activeStandards))
		for i := range activeStandards {
			activeStdByNorm[NormalizeQuestionNo(activeStandards[i].No)] = &activeStandards[i]
		}

		resOut := &persistGradeOutput{
			UsedCroppedKeys: make(map[string]bool),
			UsedSliceKeys:   make(map[string]bool),
		}
		stamp := NextMonotonicTime()
		syncQueue := make([]deferredMistakeSync, 0, len(rows)+len(prevRows))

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
			auditRec, hasAudit := in.recheckAuditByNorm[key]
			if b.RecheckMode != "smart" {
				// Live batch switched recheck_mode off before persist: force consistent not_requested audit (#99 P1-6).
				auditRec = RecheckAuditRecord{Status: RecheckAuditNotRequested, Reason: "recheck_mode_off"}
			} else if !hasAudit {
				auditRec = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "not_evaluated"}
			}
			if rcEntry, ok := in.recheckByNorm[key]; ok && b.RecheckMode == "smart" {
				liveSig := standardSignature(livePID, activeStdByNorm[key])
				if rcEntry.StdSig == liveSig && SameScore(rcEntry.Recheck.MaxScore, row.MaxScore) {
					validRecheck = rcEntry.Recheck
					auditRec.Evidence = &validRecheck.Evidence
				} else {
					auditRec = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "standard_changed"}
				}
			}
			if row.HasIncompletePages && len(row.Pages) == 0 {
				if auditRec.Status == RecheckAuditSkipped {
					auditRec.Reason = "incomplete_pages"
				}
				auditRec.Evidence = &ReviewEvidence{Reason: "missing_page"}
			}
			nextStatus := row.Status
			if message := incompleteRecheckMessage(auditRec); message != "" {
				nextStatus = "needs_review"
				row.Comment = joinNonEmptyLines(row.Comment, message)
			}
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
					resOut.UsedSliceKeys[sk] = true
				}
			}
			if hasOld && old.AnswerSliceKey != nil && *old.AnswerSliceKey != derefStr(nextSliceKey) {
				resOut.RetiredSliceKeys = append(resOut.RetiredSliceKeys, *old.AnswerSliceKey)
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
				if slotPtr.QuestionID != "" {
					qCopy := slotPtr.QuestionID
					qID = &qCopy
				}
				if _, piErr := q.GetPaperItemByID(ctx, slotPtr.ID); piErr == nil {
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
				return err
			}
			var validRecheckParts []GradedPartResult
			if validRecheck != nil {
				validRecheckParts = validRecheck.PartResults
			}
			if err := persistRecheckAuditTx(ctx, tx, upserted.ID, auditRec, validRecheckParts); err != nil {
				return err
			}
			if err := ReplaceAnswerSpatialRegionsTx(ctx, q, upserted.ID, in.docPageIDByPage, row.AnswerRegions, nextSliceKey, stamp); err != nil {
				return err
			}
			var croppedKey *string
			if !liveHasFormal {
				if ck, ok := in.croppedByNorm[key]; ok {
					cp := ck
					croppedKey = &cp
				}
			}
			syncQueue = append(syncQueue, deferredMistakeSync{upserted: upserted, slotPtr: slotPtr, croppedKey: croppedKey})
		}

		if err := persistGradeUsage(ctx, tx, b.OwnerID, in); err != nil {
			return err
		}

		// Delete obsolete question_results in deterministic COLLATE "C" ASC order (still Phase 1, Table #9)
		var removedOlds []sqlcgen.QuestionResult
		for _, old := range prevByNorm {
			removedOlds = append(removedOlds, old)
		}
		sort.Slice(removedOlds, func(i, j int) bool { return removedOlds[i].ID < removedOlds[j].ID })
		for _, old := range removedOlds {
			if old.AnswerSliceKey != nil && *old.AnswerSliceKey != "" {
				resOut.RetiredSliceKeys = append(resOut.RetiredSliceKeys, *old.AnswerSliceKey)
			}
			if err := q.DeleteQuestionResultByID(ctx, old.ID); err != nil {
				return err
			}
			fakeCorrect := sqlcgen.QuestionResult(old)
			fakeCorrect.Verdict = "correct"
			syncQueue = append(syncQueue, deferredMistakeSync{upserted: fakeCorrect})
		}

		var warnPtr *string
		if !liveHasFormal {
			warnPtr = in.answerSheetNotice
		} else if len(anomalies) > 0 {
			wMsg := FormatGradingAnomaliesWarning(anomalies)
			warnPtr = &wMsg
		}
		if err := persistSubmissionAnomaliesTx(ctx, tx, s.ID, anomalies); err != nil {
			return err
		}
		subSaved, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, q, s, "done", "批改完成", nil, warnPtr)
		if err != nil {
			return err
		}
		if len(anomalies) > 0 && subSaved.NeedsReviewCount == 0 {
			if _, err := tx.Exec(ctx, `UPDATE submissions SET needs_review_count = $2 WHERE id = $1`, s.ID, int32(len(anomalies))); err != nil {
				return err
			}
			subSaved.NeedsReviewCount = int32(len(anomalies))
		}
		resOut.Submission, resOut.OldExportKey, resOut.OldExportDetailedKey = subSaved, oldExp, oldExpDet

		if hasLinkedAs && linkedAs.State == "grading" {
			if err := q.UpdateAssignmentSubmissionGraded(ctx, sqlcgen.UpdateAssignmentSubmissionGradedParams{
				ID: linkedAs.ID, UpdatedAt: NextMonotonicTime(linkedAs.UpdatedAt),
			}); err != nil {
				return err
			}
		}

		// Phase 2 (Table #12 users -> Table #13 mistakes, COLLATE "C" ASC): ALL question_results mutations done!
		if len(prevResultIDs) > 0 {
			ms, merr := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
				OwnerID: b.OwnerID, Column2: prevResultIDs,
			})
			if merr != nil {
				return merr
			}
			var mids []string
			for _, m := range ms {
				mids = append(mids, m.ID)
			}
			sort.Strings(mids)
			for _, mid := range uniqueStrings(mids) {
				if _, lerr := q.LockMistakeByID(ctx, mid); lerr != nil && !db.IsNotFound(lerr) {
					return lerr
				}
			}
		}

		var mistakeIDsToIndex []string
		for _, item := range syncQueue {
			syncOut, serr := SyncMistakeTx(ctx, q, b.OwnerID, item.upserted, item.slotPtr, autoLocalEmbed, item.croppedKey, false)
			if serr != nil {
				return serr
			}
			resOut.RetiredFigureKeys = append(resOut.RetiredFigureKeys, syncOut.RetiredFigureKeys...)
			resOut.RetiredCorrectionKeys = append(resOut.RetiredCorrectionKeys, syncOut.RetiredCorrectionKeys...)
			if item.croppedKey != nil && syncOut.FigureImageKey != nil && *syncOut.FigureImageKey == *item.croppedKey {
				resOut.UsedCroppedKeys[*item.croppedKey] = true
			}
			if syncOut.MistakeID != "" {
				mistakeIDsToIndex = append(mistakeIDsToIndex, syncOut.MistakeID)
			}
		}
		if len(mistakeIDsToIndex) > 0 && deps.RiverClient != nil {
			if _, ierr := deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
				MistakeIDs: uniqueStrings(mistakeIDsToIndex), OwnerID: b.OwnerID,
			}, nil); ierr != nil {
				return ierr
			}
		}
		out = resOut
		return nil
	})
	return out, err
}
