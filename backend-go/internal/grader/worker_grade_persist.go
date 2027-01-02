package grader

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type persistGradeInput struct {
	subID               string
	batchID             string
	procToken           string
	startedWithFormal   bool
	initPaperID         *string
	initStandards       []StandardItem
	merged              map[string]GradedQuestion
	recheckByNorm       map[string]recheckEntry
	recheckMetasByNorm  map[string][]*AIMeta
	recheckAuditByNorm  map[string]RecheckAuditRecord
	croppedByNorm       map[string]string
	sliceKeyByNorm      map[string]string
	docPageIDByPage     map[int]string
	answerSheetNotice   *string
	detectedStudentName string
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
		lockedPaper, err := lockBatchPaperAndQuestionsTx(ctx, q, b.PaperID)
		if err != nil {
			return err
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
		activeStandards := buildActiveStandards(liveHasFormal, formalPQs, activeDraftStandardForBatch(b))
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
		// Page hints are for omissions and duplicate-no disambiguation; must not alter recheck signatures.
		located := activeStandards
		needPages := hasDuplicateStandardNos(activeStandards) && liveHasFormal
		if !needPages {
			for _, std := range activeStandards {
				_, foundNorm := in.merged[NormalizeQuestionNo(std.No)]
				_, foundSlot := in.merged["slot:"+std.PaperItemID]
				if !foundNorm && (std.PaperItemID == "" || !foundSlot) && in.answerSheetNotice == nil {
					needPages = true
					break
				}
			}
		}
		if needPages {
			located = append([]StandardItem(nil), activeStandards...)
			if err := loadStandardPages(ctx, tx, b, liveHasFormal, located); err != nil {
				return err
			}
		}
		rows, anomalies := reconcileOnPages(in.merged, located, liveHasFormal, submitted)

		// Phase 1 (Table #9 question_results, COLLATE "C" ASC): lock ALL existing rows BEFORE
		// touching Table #10 paper_items (ensureAutoDraftPaperTx), Table #11 users, or Table #12 mistakes!
		prevRows, err := q.LockQuestionResultsBySubmissionID(ctx, s.ID)
		if err != nil {
			return err
		}

		pqByID := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(formalPQs))
		pqByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(formalPQs))
		pqNormDup := make(map[string]bool)
		for _, pq := range formalPQs {
			pqByID[pq.ID] = pq
			nk := NormalizeQuestionNo(pq.No)
			if _, exists := pqByNorm[nk]; exists {
				pqNormDup[nk] = true
				delete(pqByNorm, nk)
			} else if !pqNormDup[nk] {
				pqByNorm[nk] = pq
			}
		}
		if !liveHasFormal && len(rows) > 0 {
			pqByNorm, err = ensureAutoDraftPaperTx(ctx, q, b, lockedPaper, rows, in.answerSheetNotice != nil, autoLocalEmbed)
			if err != nil {
				return err
			}
			for _, pq := range pqByNorm {
				pqByID[pq.ID] = pq
			}
		}
		prevBySlotID := make(map[string]sqlcgen.QuestionResult, len(prevRows))
		prevByNorm := make(map[string]sqlcgen.QuestionResult, len(prevRows))
		prevResultIDs := make([]string, 0, len(prevRows))
		for _, pr := range prevRows {
			if sid := firstNonEmpty(derefStr(pr.PaperItemID), derefStr(pr.PaperQuestionID)); sid != "" {
				prevBySlotID[sid] = pr
			} else {
				prevByNorm[NormalizeQuestionNo(pr.QuestionNo)] = pr
			}
			prevResultIDs = append(prevResultIDs, pr.ID)
		}
		consumedPrevID := make(map[string]bool, len(prevRows))

		activeHasDups := hasDuplicateStandardNos(activeStandards)
		activeStdByKey := make(map[string]*StandardItem, len(activeStandards)*2)
		for i := range activeStandards {
			if !activeHasDups {
				activeStdByKey[NormalizeQuestionNo(activeStandards[i].No)] = &activeStandards[i]
			}
			if activeStandards[i].PaperItemID != "" {
				activeStdByKey["slot:"+activeStandards[i].PaperItemID] = &activeStandards[i]
			}
		}

		resOut := &persistGradeOutput{
			UsedCroppedKeys: make(map[string]bool),
			UsedSliceKeys:   make(map[string]bool),
		}
		stamp := NextMonotonicTime()
		syncQueue := make([]deferredMistakeSync, 0, len(rows)+len(prevRows))

		for orderIdx, row := range rows {
			normKey := NormalizeQuestionNo(row.QuestionNo)
			key := gradedRowMapKey(row)
			var slotPtr *sqlcgen.ListPaperQuestionsByPaperIDRow
			if row.PaperItemID != "" {
				if pq, ok := pqByID[row.PaperItemID]; ok {
					cp := pq
					slotPtr = &cp
				}
			}
			if slotPtr == nil {
				if pq, ok := pqByNorm[normKey]; ok {
					cp := pq
					slotPtr = &cp
				}
			}
			var old sqlcgen.QuestionResult
			hasOld := false
			slotPtrID := ""
			if slotPtr != nil {
				slotPtrID = slotPtr.ID
			}
			for _, sid := range uniqueStrings([]string{row.PaperItemID, slotPtrID}) {
				if pr, ok := prevBySlotID[sid]; ok && !consumedPrevID[pr.ID] {
					old, hasOld = pr, true
					consumedPrevID[pr.ID] = true
					break
				}
			}
			if !hasOld {
				if pr, ok := prevByNorm[normKey]; ok && !consumedPrevID[pr.ID] {
					old, hasOld = pr, true
					consumedPrevID[pr.ID] = true
				}
			}

			var validRecheck *QuestionRecheck
			auditRec, hasAudit := in.recheckAuditByNorm[key]
			if !hasAudit && key != normKey {
				auditRec, hasAudit = in.recheckAuditByNorm[normKey]
			}
			if b.RecheckMode != "smart" {
				// Live batch switched recheck_mode off before persist: force consistent not_requested audit (#99 P1-6).
				auditRec = RecheckAuditRecord{Status: RecheckAuditNotRequested, Reason: "recheck_mode_off"}
			} else if !hasAudit {
				auditRec = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "not_evaluated"}
			}
			curStd := activeStdByKey[key]
			if curStd == nil && !activeHasDups {
				curStd = activeStdByKey[normKey]
			}
			rcEntry, hasRC := in.recheckByNorm[key]
			if !hasRC && key != normKey {
				rcEntry, hasRC = in.recheckByNorm[normKey]
			}
			if hasRC && b.RecheckMode == "smart" {
				liveSig := standardSignature(livePID, curStd)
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
			applyRecheck(&row, validRecheck, &auditRec, curStd)
			nextStatus := row.Status
			if nextStatus == "needs_review" && auditRec.Evidence == nil {
				auditRec.Evidence = BuildPrimaryReviewEvidence(row, curStd)
			}
			rcMetas := in.recheckMetasByNorm[key]
			if len(rcMetas) == 0 && key != normKey {
				rcMetas = in.recheckMetasByNorm[normKey]
			}
			combinedMeta := attachRecheckMetas(row.AIMeta, rcMetas, s.ID, key)
			if row.PositionWarning != "" && combinedMeta != nil && combinedMeta.PositionWarning == "" {
				cp := *combinedMeta
				cp.PositionWarning = TruncateRunes(row.PositionWarning, 400)
				combinedMeta = &cp
			}
			persistSlice := ShouldPersistAnswerSlice(row.Verdict, nextStatus, ExtractResultPositionWarning(row) != "", false)
			var nextSliceKey *string
			if persistSlice {
				sk, hasSK := in.sliceKeyByNorm[key]
				if !hasSK && key != normKey {
					sk, hasSK = in.sliceKeyByNorm[normKey]
				}
				if hasSK {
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
				ck, hasCK := in.croppedByNorm[key]
				if !hasCK && key != normKey {
					ck, hasCK = in.croppedByNorm[normKey]
				}
				if hasCK {
					cp := ck
					croppedKey = &cp
				}
			}
			syncQueue = append(syncQueue, deferredMistakeSync{upserted: upserted, slotPtr: slotPtr, croppedKey: croppedKey})
		}

		// Collect obsolete question_results in deterministic COLLATE "C" ASC order, and withdraw
		// their mistakes BEFORE DeleteQuestionResultByID fires ON DELETE SET NULL on mistakes.question_result_id.
		removedOlds, syncQueue := collectRemovedQuestionResults(prevRows, consumedPrevID, resOut, syncQueue)

		// Phase 2 (Table #12 users via FOR NO KEY UPDATE -> Table #13 mistakes, COLLATE "C" ASC):
		// run mistake sync while removedOlds still have non-null mistakes.question_result_id links!
		if err := syncPersistedSubmissionMistakesTx(ctx, tx, q, deps, b, s, prevResultIDs, syncQueue, autoLocalEmbed, resOut); err != nil {
			return err
		}

		for _, old := range removedOlds {
			if err := q.DeleteQuestionResultByID(ctx, old.ID); err != nil {
				return err
			}
		}

		var warnPtr *string
		if !liveHasFormal && in.answerSheetNotice != nil {
			warnPtr = in.answerSheetNotice
		} else if len(anomalies) > 0 {
			wMsg := FormatGradingAnomaliesWarning(anomalies)
			warnPtr = &wMsg
		}
		if err := persistSubmissionAnomaliesTx(ctx, tx, s.ID, anomalies); err != nil {
			return err
		}
		paperTitle := ""
		if lockedPaper != nil {
			paperTitle = lockedPaper.Title
		}
		if err := persistDetectedStudentNameTx(ctx, tx, s.ID, in.detectedStudentName, b.Title, paperTitle); err != nil {
			return err
		}
		subSaved, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, q, s, "done", "批改完成", nil, warnPtr)
		if err != nil {
			return err
		}
		resOut.Submission, resOut.OldExportKey, resOut.OldExportDetailedKey = subSaved, oldExp, oldExpDet

		if hasLinkedAs && linkedAs.State == "grading" {
			if err := q.UpdateAssignmentSubmissionGraded(ctx, sqlcgen.UpdateAssignmentSubmissionGradedParams{
				ID: linkedAs.ID, UpdatedAt: NextMonotonicTime(linkedAs.UpdatedAt),
			}); err != nil {
				return err
			}
		}

		// Record AI usage last so the ai_usage_events.owner_id FK lock (FOR KEY SHARE) runs after users lock.
		if err := persistGradeUsage(ctx, tx, b.OwnerID, in); err != nil {
			return err
		}
		out = resOut
		return nil
	})
	return out, err
}
