package grader

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type regradeCommitInput struct {
	entry          recheckEntry
	audit          RecheckAuditRecord
	ownerID        string
	usage          gradeUsage
	batchID        string
	subID          string
	rowID          string
	activeReqID    string
	graded         *GradedQuestion
	writtenCropped *string
	writtenSlice   *string
	regradeNotice  *string
}

func (w *RegradeQuestionWorker) commitRegradeTx(ctx context.Context, in regradeCommitInput) error {
	deps := w.Deps

	autoLocal := shouldAutoLocalEmbed(ctx, deps, in.batchID)

	type commitResult struct {
		committed       bool
		batchID         string
		subID           string
		upserted        sqlcgen.QuestionResult
		updatedSiblings []sqlcgen.UpdateQuestionResultGuardrailRow
		oldExp          *string
		oldExpDet       *string
		nextSliceKey    *string
		retiredSliceKey *string
		syncOut         *SyncMistakeOut
	}
	var cr commitResult

	err := runTxWithLockRetry(ctx, deps.Pool, func(tx pgx.Tx, tq *sqlcgen.Queries) (err error) {
		cr = commitResult{}
		// Keep usage even if a newer request superseded the result. Insert last
		// because the owner foreign key takes a lock on users.
		defer func() {
			if err == nil {
				err = in.usage.persist(ctx, tx, in.ownerID)
			}
		}()
		// Strict 13-table lock order: #2 batches -> #7 submissions -> #9 question_results(ALL ASC) -> #12 users -> #13 mistakes
		liveBatch, err := tq.LockBatchByID(ctx, in.batchID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		liveSub, err := tq.LockSubmissionByID(ctx, in.subID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		// Lock ALL question_results for this submission in COLLATE "C" ASC order up front!
		siblings, err := tq.LockQuestionResultsBySubmissionID(ctx, liveSub.ID)
		if err != nil {
			return err
		}
		var liveRow *sqlcgen.QuestionResult
		for i := range siblings {
			if siblings[i].ID == in.rowID {
				cp := siblings[i]
				liveRow = &cp
				break
			}
		}
		if liveRow == nil || liveRow.Status != "regrading" {
			return nil
		}
		var liveOpts RegradeOptions
		if len(liveRow.RegradeOptions) > 0 && string(liveRow.RegradeOptions) != "null" {
			_ = json.Unmarshal(liveRow.RegradeOptions, &liveOpts)
		}
		if derefStr(liveOpts.RequestID) != in.activeReqID {
			return nil
		}

		liveFormal := hasFormalPaperRead(ctx, tq, liveBatch.PaperID)
		var slot *sqlcgen.ListPaperQuestionsByPaperIDRow
		if liveRow.PaperQuestionID != nil && *liveRow.PaperQuestionID != "" {
			if pq, perr := tq.GetPaperQuestionByID(ctx, *liveRow.PaperQuestionID); perr == nil {
				cp := sqlcgen.ListPaperQuestionsByPaperIDRow(pq)
				slot = &cp
			}
		} else if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
			if pqs, perr := tq.ListPaperQuestionsByPaperID(ctx, *liveBatch.PaperID); perr == nil {
				for i := range pqs {
					if NormalizeQuestionNo(pqs[i].No) == NormalizeQuestionNo(liveRow.QuestionNo) {
						slot = &pqs[i]
						break
					}
				}
			}
		}
		standards, err := loadBatchStandards(ctx, tq, liveBatch, liveFormal)
		if err != nil {
			return err
		}
		var standard *StandardItem
		for i := range standards {
			if NormalizeQuestionNo(standards[i].No) == NormalizeQuestionNo(liveRow.QuestionNo) {
				standard = &standards[i]
				break
			}
		}
		constraint := standard
		if constraint == nil {
			constraint = &StandardItem{No: liveRow.QuestionNo, MaxScore: liveRow.MaxScore}
		}
		checked := *in.graded
		if !liveOpts.RecheckOnly {
			checked = CheckStandard(checked, constraint)
		}
		audit, rc := in.audit, in.entry.Recheck
		var pid *string
		if liveFormal {
			pid = liveBatch.PaperID
		}
		if liveBatch.RecheckMode != "smart" {
			audit, rc = RecheckAuditRecord{Status: RecheckAuditNotRequested, Reason: "recheck_mode_off"}, nil
		} else if rc != nil && (in.entry.StdSig != standardSignature(pid, standard) || !SameScore(rc.MaxScore, checked.MaxScore)) {
			audit, rc = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "standard_changed"}, nil
		}
		var cleanedLiveMeta *AIMeta
		if !liveOpts.RecheckOnly && len(liveRow.AiMeta) > 0 && string(liveRow.AiMeta) != "null" {
			var m AIMeta
			if json.Unmarshal(liveRow.AiMeta, &m) == nil {
				m.PositionWarning = ""
				cleanedLiveMeta = &m
			}
		}
		mergedMeta := MergeAIMetaCalls(checked.AIMeta, cleanedLiveMeta)

		auditIn := make([]GradedQuestion, 0, len(siblings))
		for _, sib := range siblings {
			if sib.ID == liveRow.ID {
				auditIn = append(auditIn, GradedQuestion{
					QuestionNo: liveRow.QuestionNo, Page: checked.Page, Pages: checked.Pages,
					AnchorY: checked.AnchorY, AnswerRegions: stripRegionWarnings(checked.AnswerRegions),
				})
			} else {
				var sp []int
				var sr []AnswerRegion
				_ = json.Unmarshal(sib.Pages, &sp)
				_ = json.Unmarshal(sib.AnswerRegions, &sr)
				auditIn = append(auditIn, GradedQuestion{
					QuestionNo: sib.QuestionNo, Page: int(sib.Page), Pages: sp, AnchorY: sib.AnchorY,
					AnswerRegions: stripRegionWarnings(sr),
				})
			}
		}
		auditMap := AuditSubmissionAnswerRegions(auditIn)
		targetWarn := FormatPositionWarning(auditMap[NormalizeQuestionNo(liveRow.QuestionNo)])
		if targetWarn == "" {
			targetWarn = ExtractResultPositionWarning(checked)
		}
		finalRegions := applyWarningToRegions(checked.AnswerRegions, targetWarn)
		finalMeta := applyWarningToMeta(mergedMeta, targetWarn)

		checked.PositionWarning, checked.AnswerRegions, checked.AIMeta = targetWarn, finalRegions, finalMeta
		applyRecheck(&checked, rc, &audit, standard)
		if checked.Status == "needs_review" && audit.Evidence == nil {
			audit.Evidence = BuildPrimaryReviewEvidence(checked, standard)
		}
		if liveOpts.RecheckOnly && rc == nil {
			checked.Comment = liveRow.Comment
		}
		var recheckBytes []byte
		var recheckParts []GradedPartResult
		if rc != nil {
			recheckBytes = mustMarshalNoEscape(rc)
			recheckParts = rc.PartResults
		}
		persistSlice := ShouldPersistAnswerSlice(checked.Verdict, checked.Status, targetWarn != "", false)
		var nextSliceKey *string
		if persistSlice {
			if in.writtenSlice != nil {
				nextSliceKey = in.writtenSlice
			} else {
				nextSliceKey = liveRow.AnswerSliceKey
			}
		}
		var retiredSliceKey *string
		if liveRow.AnswerSliceKey != nil && *liveRow.AnswerSliceKey != derefStr(nextSliceKey) {
			retiredSliceKey = liveRow.AnswerSliceKey
		}

		var pqID, qID, piID *string
		if slot != nil {
			idCopy := slot.ID
			pqID = &idCopy
			if slot.QuestionID != "" {
				qCopy := slot.QuestionID
				qID = &qCopy
			}
			if _, perr := tq.GetPaperItemByID(ctx, slot.ID); perr == nil {
				piCopy := slot.ID
				piID = &piCopy
			}
		} else {
			qID, piID = liveRow.QuestionID, liveRow.PaperItemID
		}
		var aiMetaBytes []byte
		if finalMeta != nil {
			aiMetaBytes = mustMarshalNoEscape(SanitizeAIMeta(finalMeta))
		}
		nowStamp := NextMonotonicTime(liveRow.UpdatedAt)
		upserted, err := tq.UpsertQuestionResult(ctx, sqlcgen.UpsertQuestionResultParams{
			ID: liveRow.ID, SubmissionID: liveSub.ID, PaperQuestionID: pqID, QuestionID: qID, PaperItemID: piID,
			OrderIndex: liveRow.OrderIndex, QuestionNo: liveRow.QuestionNo, Page: int32(max(1, checked.Page)),
			Pages: mustMarshalNoEscape(nonNilInts(checked.Pages)), AnchorY: checked.AnchorY, Verdict: checked.Verdict,
			Score: checked.Score, MaxScore: checked.MaxScore, Status: checked.Status,
			StudentAnswerLatex: checked.StudentAnswerLatex, SelectedOption: checked.SelectedOption,
			AnswerRegions: mustMarshalNoEscape(nonNilRegions(finalRegions)), AnswerSliceKey: nextSliceKey,
			PartResults: mustMarshalNoEscape(nonNilParts(checked.PartResults)), Comment: checked.Comment,
			WrongExcerptLatex: checked.WrongExcerptLatex, StudentSteps: mustMarshalNoEscape(nonNilStrings(checked.StudentSteps)),
			StepScores: mustMarshalNoEscape(nonNilStepScores(checked.StepScores)), StepScoresOverridden: checked.StepScoresOverridden,
			ErrorTag: checked.ErrorTag, TeacherOverridden: false, AiMeta: aiMetaBytes, RegradeOptions: nil, Recheck: recheckBytes,
			UpdatedAt: nowStamp,
		})
		if err != nil {
			return err
		}
		if err := persistRecheckAuditTx(ctx, tx, upserted.ID, audit, recheckParts); err != nil {
			return err
		}

		// Sync spatial_regions with the new answer_regions & answer_slice_key so no dangling refs remain!
		pageSetID := liveSub.ID
		if liveSub.RenderedPageSetID != nil && *liveSub.RenderedPageSetID != "" {
			pageSetID = *liveSub.RenderedPageSetID
		}
		docPageIDByPage := make(map[int]string)
		if dPages, derr := tq.ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
			OwnerType: "submission", OwnerID: liveSub.ID, PageSetID: pageSetID,
		}); derr == nil {
			for _, dp := range dPages {
				docPageIDByPage[int(dp.PageIndex)] = dp.ID
			}
		}
		if err := ReplaceAnswerSpatialRegionsTx(ctx, tq, upserted.ID, docPageIDByPage, finalRegions, nextSliceKey, nowStamp); err != nil {
			return err
		}

		// All siblings are ALREADY locked in COLLATE "C" ASC order above; update guardrails cleanly.
		var updatedSibs []sqlcgen.UpdateQuestionResultGuardrailRow
		for _, sib := range siblings {
			if sib.ID == liveRow.ID {
				continue
			}
			nextWarn := FormatPositionWarning(auditMap[NormalizeQuestionNo(sib.QuestionNo)])
			var sr []AnswerRegion
			var sm *AIMeta
			_ = json.Unmarshal(sib.AnswerRegions, &sr)
			if len(sib.AiMeta) > 0 && string(sib.AiMeta) != "null" {
				var m AIMeta
				if json.Unmarshal(sib.AiMeta, &m) == nil {
					sm = &m
				}
			}
			if nextWarn == ExtractResultPositionWarning(GradedQuestion{AnswerRegions: sr, AIMeta: sm}) {
				continue
			}
			var sibMetaBytes []byte
			if nextM := applyWarningToMeta(sm, nextWarn); nextM != nil {
				sibMetaBytes = mustMarshalNoEscape(SanitizeAIMeta(nextM))
			}
			uSib, uerr := tq.UpdateQuestionResultGuardrail(ctx, sqlcgen.UpdateQuestionResultGuardrailParams{
				ID: sib.ID, AnswerRegions: mustMarshalNoEscape(nonNilRegions(applyWarningToRegions(sr, nextWarn))),
				AiMeta: sibMetaBytes, UpdatedAt: NextMonotonicTime(sib.UpdatedAt),
			})
			if uerr != nil {
				return uerr
			}
			updatedSibs = append(updatedSibs, uSib)
		}

		nextWarn := liveSub.AnswerSheetWarning
		var anomalyCnt int32
		if liveFormal {
			// Preserve formal-paper anomaly warning & count when grading_anomalies are recorded (#98 P1-5).
			_ = tx.QueryRow(ctx, `SELECT coalesce(jsonb_array_length(grading_anomalies), 0)::int FROM submissions WHERE id = $1`, liveSub.ID).Scan(&anomalyCnt)
			if anomalyCnt == 0 {
				nextWarn = nil
			}
		} else if in.regradeNotice != nil {
			nextWarn = in.regradeNotice
		}
		recompSub, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, tq, liveSub, liveSub.Status, liveSub.ProgressText, liveSub.Error, nextWarn)
		if err != nil {
			return err
		}
		if anomalyCnt > 0 && recompSub.NeedsReviewCount == 0 {
			if _, err := tx.Exec(ctx, `UPDATE submissions SET needs_review_count = $2 WHERE id = $1`, liveSub.ID, anomalyCnt); err != nil {
				return err
			}
		}

		// Phase 2 (Tables #12 users -> #13 mistakes): after ALL question_results mutations are done!
		var croppedForMistake *string
		if !liveFormal {
			croppedForMistake = in.writtenCropped
		}
		syncOut, err := SyncMistakeTx(ctx, tq, liveBatch.OwnerID, upserted, slot, autoLocal, croppedForMistake, false)
		if err != nil {
			return err
		}
		if syncOut.MistakeID != "" && deps.RiverClient != nil {
			if _, ierr := deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
				MistakeIDs: []string{syncOut.MistakeID}, OwnerID: liveBatch.OwnerID,
			}, nil); ierr != nil {
				return ierr
			}
		}

		cr = commitResult{
			committed: true, batchID: liveBatch.ID, subID: liveSub.ID,
			upserted: upserted, updatedSiblings: updatedSibs,
			oldExp: oldExp, oldExpDet: oldExpDet,
			nextSliceKey: nextSliceKey, retiredSliceKey: retiredSliceKey, syncOut: syncOut,
		}
		return nil
	})
	if err != nil || !cr.committed {
		return err
	}

	_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
		Type: "result", BatchID: cr.batchID, SubmissionID: cr.subID, ResultID: cr.upserted.ID, Status: cr.upserted.Status,
	})
	for _, sib := range cr.updatedSiblings {
		_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
			Type: "result", BatchID: cr.batchID, SubmissionID: sib.SubmissionID, ResultID: sib.ID, Status: sib.Status,
		})
	}
	if cr.oldExp != nil {
		_ = deps.Store.Delete(ctx, *cr.oldExp)
	}
	if cr.oldExpDet != nil {
		_ = deps.Store.Delete(ctx, *cr.oldExpDet)
	}
	if in.writtenCropped != nil && (cr.syncOut.FigureImageKey == nil || *cr.syncOut.FigureImageKey != *in.writtenCropped) {
		_ = deps.Store.Delete(ctx, *in.writtenCropped)
	}
	if in.writtenSlice != nil && (cr.nextSliceKey == nil || *cr.nextSliceKey != *in.writtenSlice) {
		_ = deps.Store.Delete(ctx, *in.writtenSlice)
	}
	var slices []string
	if cr.retiredSliceKey != nil {
		slices = append(slices, *cr.retiredSliceKey)
	}
	CleanupRetiredAssets(ctx, deps.Pool, deps.Store, slices,
		cr.syncOut.RetiredFigureKeys, cr.syncOut.RetiredCorrectionKeys)
	_ = ReconcileBatchConsensus(ctx, deps, cr.batchID)
	return nil
}
