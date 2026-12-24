package grader

import (
	"context"
	"encoding/json"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type regradeCommitInput struct {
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
	q := sqlcgen.New(deps.Pool)
	autoLocal := shouldAutoLocalEmbed(ctx, q, in.batchID)

	tx, err := deps.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tq := sqlcgen.New(tx)

	// Strict lock order: batches -> submissions -> question_results(asc) -> users -> mistakes
	liveBatch, err := tq.LockBatchByID(ctx, in.batchID)
	if err != nil {
		return err
	}
	liveSub, err := tq.LockSubmissionByID(ctx, in.subID)
	if err != nil {
		return err
	}
	liveRow, err := tq.LockQuestionResultByID(ctx, in.rowID)
	if err != nil || liveRow.Status != "regrading" {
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
	constraint := &StandardItem{No: liveRow.QuestionNo, MaxScore: liveRow.MaxScore}
	if liveFormal && slot != nil {
		stds := buildActiveStandards(true, []sqlcgen.ListPaperQuestionsByPaperIDRow{*slot}, nil)
		if len(stds) > 0 {
			constraint = &stds[0]
		}
	} else if !liveFormal {
		if ds := ParseDraftStandard(liveBatch.DraftStandard); ds != nil && ds.Status == "ready" {
			for _, dq := range ds.Questions {
				if NormalizeQuestionNo(dq.No) == NormalizeQuestionNo(liveRow.QuestionNo) {
					constraint = &StandardItem{No: liveRow.QuestionNo, MaxScore: dq.MaxScore, Rubric: dq.Rubric}
					break
				}
			}
		}
	}
	checked := CheckStandard(*in.graded, constraint)

	var cleanedLiveMeta *AIMeta
	if len(liveRow.AiMeta) > 0 && string(liveRow.AiMeta) != "null" {
		var m AIMeta
		if json.Unmarshal(liveRow.AiMeta, &m) == nil {
			m.PositionWarning = ""
			cleanedLiveMeta = &m
		}
	}
	mergedMeta := MergeAIMetaCalls(checked.AIMeta, cleanedLiveMeta)

	siblings, _ := tq.ListQuestionResultsBySubmissionID(ctx, liveSub.ID)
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
	finalRegions := applyWarningToRegions(checked.AnswerRegions, targetWarn)
	finalMeta := applyWarningToMeta(mergedMeta, targetWarn)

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
		pqID, qID = &idCopy, slot.QuestionID
		if _, err := tq.GetPaperItemByID(ctx, slot.ID); err == nil {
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
	upserted, err := tq.UpsertQuestionResult(ctx, sqlcgen.UpsertQuestionResultParams{
		ID: liveRow.ID, SubmissionID: liveSub.ID, PaperQuestionID: pqID, QuestionID: qID, PaperItemID: piID,
		OrderIndex: liveRow.OrderIndex, QuestionNo: liveRow.QuestionNo, Page: int32(max(1, checked.Page)),
		Pages: mustMarshalNoEscape(nonNilInts(checked.Pages)), AnchorY: checked.AnchorY, Verdict: checked.Verdict,
		Score: checked.Score, MaxScore: checked.MaxScore, Status: checked.Status,
		StudentAnswerLatex: checked.StudentAnswerLatex, SelectedOption: checked.SelectedOption,
		AnswerRegions: mustMarshalNoEscape(nonNilRegions(finalRegions)), AnswerSliceKey: nextSliceKey,
		PartResults: mustMarshalNoEscape(nonNilParts(checked.PartResults)), Comment: checked.Comment,
		WrongExcerptLatex: checked.WrongExcerptLatex, StudentSteps: mustMarshalNoEscape(nonNilStrings(checked.StudentSteps)),
		StepScores: mustMarshalNoEscape(nonNilStepScores(checked.StepScores)), StepScoresOverridden: false,
		ErrorTag: checked.ErrorTag, TeacherOverridden: false, AiMeta: aiMetaBytes, RegradeOptions: nil, Recheck: nil,
		UpdatedAt: NextMonotonicTime(liveRow.UpdatedAt),
	})
	if err != nil {
		return err
	}
	var updatedSiblings []sqlcgen.UpdateQuestionResultGuardrailRow
	sort.Slice(siblings, func(i, j int) bool { return siblings[i].ID < siblings[j].ID })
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
		lockedSib, lerr := tq.LockQuestionResultByID(ctx, sib.ID)
		if lerr != nil {
			continue
		}
		var sibMetaBytes []byte
		if nextM := applyWarningToMeta(sm, nextWarn); nextM != nil {
			sibMetaBytes = mustMarshalNoEscape(SanitizeAIMeta(nextM))
		}
		if uSib, uerr := tq.UpdateQuestionResultGuardrail(ctx, sqlcgen.UpdateQuestionResultGuardrailParams{
			ID: lockedSib.ID, AnswerRegions: mustMarshalNoEscape(nonNilRegions(applyWarningToRegions(sr, nextWarn))),
			AiMeta: sibMetaBytes, UpdatedAt: NextMonotonicTime(lockedSib.UpdatedAt),
		}); uerr == nil {
			updatedSiblings = append(updatedSiblings, uSib)
		}
	}

	var croppedForMistake *string
	if !liveFormal {
		croppedForMistake = in.writtenCropped
	}
	syncOut, err := SyncMistakeTx(ctx, tq, liveBatch.OwnerID, upserted, slot, autoLocal, croppedForMistake, false)
	if err != nil {
		return err
	}
	nextWarn := liveSub.AnswerSheetWarning
	if liveFormal {
		nextWarn = nil
	} else if in.regradeNotice != nil {
		nextWarn = in.regradeNotice
	}
	_, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, tq, liveSub, liveSub.Status, liveSub.ProgressText, liveSub.Error, nextWarn)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}

	_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
		Type: "result", BatchID: liveBatch.ID, SubmissionID: liveSub.ID, ResultID: upserted.ID, Status: upserted.Status,
	})
	for _, sib := range updatedSiblings {
		_ = PublishBatchEvent(ctx, deps.Pool, BatchEventPayload{
			Type: "result", BatchID: liveBatch.ID, SubmissionID: sib.SubmissionID, ResultID: sib.ID, Status: sib.Status,
		})
	}
	if oldExp != nil {
		_ = deps.Store.Delete(ctx, *oldExp)
	}
	if oldExpDet != nil {
		_ = deps.Store.Delete(ctx, *oldExpDet)
	}
	if in.writtenCropped != nil && (syncOut.FigureImageKey == nil || *syncOut.FigureImageKey != *in.writtenCropped) {
		_ = deps.Store.Delete(ctx, *in.writtenCropped)
	}
	if in.writtenSlice != nil && (nextSliceKey == nil || *nextSliceKey != *in.writtenSlice) {
		_ = deps.Store.Delete(ctx, *in.writtenSlice)
	}
	if retiredSliceKey != nil {
		_ = deps.Store.Delete(ctx, *retiredSliceKey)
	}
	CleanupRetiredFigureKeys(ctx, q, deps.Store, syncOut.RetiredFigureKeys)
	CleanupRetiredCorrectionKeys(ctx, deps.Store, syncOut.RetiredCorrectionKeys)
	return nil
}

// FailRegradeTx reverts a stuck 'regrading' question_result to 'needs_review' and emits NOTIFY.
func FailRegradeTx(ctx context.Context, pool *pgxpool.Pool, store storage.Store, resultID, expectedReqID, reason string) error {
	row, err := sqlcgen.New(pool).GetQuestionResultByID(ctx, resultID)
	if err != nil {
		return err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlcgen.New(tx)
	sub, err := q.LockSubmissionByID(ctx, row.SubmissionID)
	if err != nil {
		return err
	}
	live, err := q.LockQuestionResultByID(ctx, resultID)
	if err != nil || live.Status != "regrading" {
		return nil
	}
	var opts RegradeOptions
	if len(live.RegradeOptions) > 0 && string(live.RegradeOptions) != "null" {
		_ = json.Unmarshal(live.RegradeOptions, &opts)
	}
	if derefStr(opts.RequestID) != expectedReqID {
		return nil
	}
	comment := live.Comment
	if r := strings.TrimSpace(SanitizeDiagnosticText(reason)); r != "" {
		comment = TruncateRunes(joinNonEmptyLines(comment, "重批失败："+r), 6000)
	}
	failedRow, err := q.FailQuestionResultRegrade(ctx, sqlcgen.FailQuestionResultRegradeParams{
		ID: live.ID, Comment: comment, UpdatedAt: NextMonotonicTime(live.UpdatedAt),
	})
	if err != nil {
		return err
	}
	subSaved, oldExp, oldExpDet, err := RecomputeSubmissionTx(ctx, q, sub, sub.Status, sub.ProgressText, sub.Error, sub.AnswerSheetWarning)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
		Type: "result", BatchID: subSaved.BatchID, SubmissionID: subSaved.ID, ResultID: failedRow.ID, Status: failedRow.Status,
	})
	_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
		Type: "submission", BatchID: subSaved.BatchID, SubmissionID: subSaved.ID, Status: subSaved.Status,
		ProgressText: subSaved.ProgressText, PageCount: subSaved.PageCount,
	})
	if store != nil {
		if oldExp != nil {
			_ = store.Delete(ctx, *oldExp)
		}
		if oldExpDet != nil {
			_ = store.Delete(ctx, *oldExpDet)
		}
	}
	return nil
}

func canRegradeRow(ctx context.Context, q *sqlcgen.Queries, paperID *string, row sqlcgen.GetQuestionResultByIDRow) bool {
	if row.QuestionID == nil || *row.QuestionID == "" {
		return true
	}
	if paperID == nil || *paperID == "" {
		return false
	}
	slots, err := q.ListPaperQuestionsByPaperID(ctx, *paperID)
	if err != nil {
		return false
	}
	targetNorm := NormalizeQuestionNo(row.QuestionNo)
	slotID := firstNonEmpty(derefStr(row.PaperQuestionID), derefStr(row.PaperItemID))
	for _, s := range slots {
		if NormalizeQuestionNo(s.No) == targetNorm {
			return derefStr(s.QuestionID) == *row.QuestionID && (slotID == "" || s.ID == slotID)
		}
	}
	return false
}

func stripRegionWarnings(regs []AnswerRegion) []AnswerRegion {
	out := make([]AnswerRegion, len(regs))
	for i, r := range regs {
		r.Warning = ""
		out[i] = r
	}
	return out
}

func applyWarningToRegions(regs []AnswerRegion, warning string) []AnswerRegion {
	out := stripRegionWarnings(regs)
	if warning == "" {
		return out
	}
	for i := range out {
		if i == 0 || out[i].Kind == "work" {
			out[i].Warning = warning
		}
	}
	return out
}

func applyWarningToMeta(m *AIMeta, warning string) *AIMeta {
	if m == nil {
		return nil
	}
	cp := *m
	cp.PositionWarning = warning
	return &cp
}
