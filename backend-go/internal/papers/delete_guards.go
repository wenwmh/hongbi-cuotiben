package papers

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func (s *Service) handleDeletePaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	expTime, hasExp, err := parseExpectedUpdatedAt(r.URL.Query().Get("expectedUpdatedAt"))
	if err != nil {
		return err
	}
	if _, err := s.readPaper(r.Context(), actor, paperID); err != nil {
		return err
	}

	type deleteOutcome struct {
		live           sqlcgen.Paper
		retiredFigKeys []string
	}
	out, err := withLockOrderRetry(r.Context(), func() (deleteOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return deleteOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Strict 15-SQL global COLLATE "C" lock order:
		// batches -> papers -> questions -> assignments -> submissions -> paper_items -> paper_questions
		live, lockedBatchIDs, err := lockPaperForDeletionTx(r.Context(), qtx, paperID)
		if err != nil {
			return deleteOutcome{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return deleteOutcome{}, err
		}
		if hasExp && !updatedAtMatches(expTime, live.UpdatedAt) {
			return deleteOutcome{}, errPrecondition("试卷已发生变化，请刷新后重新确认删除", map[string]any{"paper": toPaperView(live)})
		}
		if live.Status == "queued" || live.Status == "extracting" {
			return deleteOutcome{}, errConflict("请等待提取完成")
		}

		lockedQs, err := qtx.LockPaperReferencedQuestions(r.Context(), sqlcgen.LockPaperReferencedQuestionsParams{
			PaperID: live.ID,
			Column2: "",
		})
		if err != nil {
			return deleteOutcome{}, err
		}
		prelockedQMap := make(map[string]sqlcgen.LockPaperReferencedQuestionsRow, len(lockedQs))
		for _, q := range lockedQs {
			prelockedQMap[q.ID] = q
		}

		items, mirrors, err := guardPaperDeletionTx(r.Context(), qtx, live.ID, lockedBatchIDs, "")
		if err != nil {
			return deleteOutcome{}, err
		}

		var retiredFigKeys []string
		var refQIDs []string
		for _, it := range items {
			refQIDs = append(refQIDs, it.QuestionID)
		}
		for _, m := range mirrors {
			if m.QuestionID != "" {
				refQIDs = append(refQIDs, m.QuestionID)
			}
			retiredFigKeys = append(retiredFigKeys, collectFigureKeys(m.FigureImageKey, parseStructuredOptions(m.StructuredOptions), parseQuestionParts(m.Parts))...)
		}

		stamp := nextUpdatedAt(s.now(), live.UpdatedAt)
		if err := qtx.DeleteDocumentPagesByOwner(r.Context(), sqlcgen.DeleteDocumentPagesByOwnerParams{
			OwnerType: "paper",
			OwnerID:   live.ID,
		}); err != nil {
			return deleteOutcome{}, err
		}
		// Cascade deletes paper_items & paper_questions ONLY; independent pool questions remain intact!
		if err := qtx.DeletePaperByID(r.Context(), live.ID); err != nil {
			return deleteOutcome{}, err
		}
		if err := refreshQuestionUsageWithMapTx(r.Context(), qtx, refQIDs, stamp, prelockedQMap); err != nil {
			return deleteOutcome{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return deleteOutcome{}, err
		}
		return deleteOutcome{live: live, retiredFigKeys: retiredFigKeys}, nil
	})
	if err != nil {
		return err
	}

	// Best-effort post-commit storage cleanup
	if s.store != nil {
		for _, f := range append(parseSourceAssets(out.live.SourceFiles), parseSourceAssets(out.live.AnswerFiles)...) {
			_ = s.store.Delete(r.Context(), f.Key)
		}
		for i := int32(1); i <= out.live.PageCount; i++ {
			_ = s.store.Delete(r.Context(), fmt.Sprintf("papers/%s/pages/page-%d-preview.jpg", out.live.ID, i))
			_ = s.store.Delete(r.Context(), fmt.Sprintf("papers/%s/pages/page-%d-full.jpg", out.live.ID, i))
		}
		s.cleanupRetiredFigureKeys(r.Context(), out.retiredFigKeys)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func lockPaperForDeletionTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string) (sqlcgen.Paper, map[string]bool, error) {
	preBatches, err := qtx.ListBatchesByPaperID(ctx, &paperID)
	if err != nil {
		return sqlcgen.Paper{}, nil, err
	}
	lockedIDs := make(map[string]bool, len(preBatches))
	if len(preBatches) > 0 {
		bids := make([]string, len(preBatches))
		for i, b := range preBatches {
			bids[i] = b.ID
		}
		locked, err := qtx.LockBatchesByIDs(ctx, uniqueNonEmptySorted(bids))
		if err != nil {
			return sqlcgen.Paper{}, nil, err
		}
		for _, b := range locked {
			if b.PaperID != nil && *b.PaperID == paperID {
				lockedIDs[b.ID] = true
			}
		}
	}
	paper, err := qtx.LockPaperByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Paper{}, nil, errNotFound("记录不存在")
		}
		return sqlcgen.Paper{}, nil, err
	}
	return paper, lockedIDs, nil
}

func guardPaperDeletionTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperID string,
	lockedBatchIDs map[string]bool,
	positionID string,
) ([]sqlcgen.PaperItem, []sqlcgen.LockPaperQuestionsByPaperRow, error) {
	batches, err := qtx.ListBatchesByPaperID(ctx, &paperID)
	if err != nil {
		return nil, nil, err
	}
	batchIDs := make([]string, 0, len(batches))
	for _, b := range batches {
		if !lockedBatchIDs[b.ID] {
			return nil, nil, errConflict("试卷关联的批次已变化，请刷新后重新确认")
		}
		batchIDs = append(batchIDs, b.ID)
	}
	if len(batchIDs) > 0 {
		// Global COLLATE "C" ordering across ALL assignments for all batches (PR #73 Review P1-2)
		asgns, err := qtx.LockAssignmentsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return nil, nil, err
		}
		asgnIDs := make([]string, 0, len(asgns))
		for _, a := range asgns {
			if a.Status == "open" {
				return nil, nil, errConflict("试卷仍关联开放作业，删除会影响学生作答")
			}
			asgnIDs = append(asgnIDs, a.ID)
		}
		// Global COLLATE "C" ordering across ALL submissions (prevents retry enqueue race)
		subs, err := qtx.LockSubmissionsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return nil, nil, err
		}
		for _, sub := range subs {
			if sub.Status == "queued" || sub.Status == "grading" {
				return nil, nil, errConflict("试卷仍有排队或正在批改的答卷，删除会影响批改")
			}
			if positionID == "" && sub.Status == "done" {
				return nil, nil, errConflict("试卷已有批改结果，删除会影响历史答卷")
			}
		}
		if len(asgnIDs) > 0 {
			cnt, err := qtx.CountAssignmentSubmissionsByAssignmentIDs(ctx, asgnIDs)
			if err != nil {
				return nil, nil, err
			}
			if cnt.ActiveCount > 0 {
				return nil, nil, errConflict("试卷仍有待批或正在批改的作业，删除会影响批改标准")
			}
			if positionID == "" && cnt.TotalCount > 0 {
				return nil, nil, errConflict("试卷已有批改或发回记录，删除会影响历史答卷")
			}
		}
	}

	// Lock ALL paper_items (#10) for this paper once in global COLLATE "C" order
	// so subsequent deletion & remaining-slot order compaction never acquire out-of-order or duplicate locks.
	allMirrors, err := qtx.LockPaperQuestionsByPaper(ctx, sqlcgen.LockPaperQuestionsByPaperParams{
		PaperID: paperID,
		Column2: "",
	})
	if err != nil {
		return nil, nil, err
	}
	allItems := make([]sqlcgen.PaperItem, len(allMirrors))
	for i, m := range allMirrors {
		allItems[i] = sqlcgen.PaperItem{
			ID: m.ID, PaperID: m.PaperID, QuestionID: m.QuestionID, OwnerID: m.OwnerID,
			OrderIndex: m.OrderIndex, No: m.No, MaxScore: m.MaxScore,
			PartScoresOverride: m.PartScoresOverride, RubricOverride: m.RubricOverride,
			CreatedAt: m.CreatedAt, UpdatedAt: m.ItemUpdatedAt,
		}
	}
	items := allItems
	mirrors := allMirrors
	if positionID != "" {
		items = nil
		for _, it := range allItems {
			if it.ID == positionID {
				items = append(items, it)
			}
		}
		mirrors = nil
		for _, m := range allMirrors {
			if m.ID == positionID {
				mirrors = append(mirrors, m)
			}
		}
	}
	if len(items) > 0 || len(mirrors) > 0 {
		itemIDs := make([]string, len(items))
		for i, it := range items {
			itemIDs[i] = it.ID
		}
		mirrorIDs := make([]string, len(mirrors))
		for i, m := range mirrors {
			mirrorIDs[i] = m.ID
		}
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: itemIDs,
			Column2: mirrorIDs,
		})
		if err != nil {
			return nil, nil, err
		}
		if hist.HasResults {
			return nil, nil, errConflict("试卷题目已有批改结果，删除会影响历史答卷")
		}
		if hist.HasMistakes {
			return nil, nil, errConflict("试卷题目仍关联错题记录，删除会影响历史记录")
		}
	}
	return items, mirrors, nil
}

func lockPaperBatchesTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string) (sqlcgen.Paper, []sqlcgen.ListBatchesByPaperIDRow, error) {
	pre, err := qtx.ListBatchesByPaperID(ctx, &paperID)
	if err != nil {
		return sqlcgen.Paper{}, nil, err
	}
	known := make(map[string]bool, len(pre))
	if len(pre) > 0 {
		bids := make([]string, len(pre))
		for i, b := range pre {
			bids[i] = b.ID
			known[b.ID] = true
		}
		if _, err := qtx.LockBatchesByIDs(ctx, uniqueNonEmptySorted(bids)); err != nil {
			return sqlcgen.Paper{}, nil, err
		}
	}
	paper, err := qtx.LockPaperByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Paper{}, nil, errNotFound("记录不存在")
		}
		return sqlcgen.Paper{}, nil, err
	}
	liveBatches, err := qtx.ListBatchesByPaperID(ctx, &paperID)
	if err != nil {
		return sqlcgen.Paper{}, nil, err
	}
	for _, b := range liveBatches {
		if !known[b.ID] {
			return sqlcgen.Paper{}, nil, errConflict("试卷关联批次已变化，请刷新后重试。")
		}
	}
	return paper, liveBatches, nil
}

func assertPaperIdleTx(ctx context.Context, qtx *sqlcgen.Queries, paper sqlcgen.Paper, batches []sqlcgen.ListBatchesByPaperIDRow, busyMsg string) error {
	if paper.Status == "queued" || paper.Status == "extracting" {
		return errConflict(busyMsg)
	}
	batchIDs := make([]string, 0, len(batches))
	for _, b := range batches {
		if b.Published {
			return errConflict(busyMsg)
		}
		batchIDs = append(batchIDs, b.ID)
	}
	if len(batchIDs) == 0 {
		return nil
	}
	asgns, err := qtx.LockAssignmentsByBatchIDs(ctx, batchIDs)
	if err != nil {
		return err
	}
	asgnIDs := make([]string, 0, len(asgns))
	for _, a := range asgns {
		if a.Status == "open" {
			return errConflict(busyMsg)
		}
		asgnIDs = append(asgnIDs, a.ID)
	}
	if len(asgnIDs) > 0 {
		cnt, err := qtx.CountAssignmentSubmissionsByAssignmentIDs(ctx, asgnIDs)
		if err != nil {
			return err
		}
		if cnt.ActiveCount > 0 {
			return errConflict(busyMsg)
		}
	}
	subs, err := qtx.LockSubmissionsByBatchIDs(ctx, batchIDs)
	if err != nil {
		return err
	}
	for _, sub := range subs {
		if sub.Status == "queued" || sub.Status == "grading" {
			return errConflict(busyMsg)
		}
	}
	return nil
}

func refreshQuestionUsageWithMapTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	qids []string,
	stamp time.Time,
	prelocked map[string]sqlcgen.LockPaperReferencedQuestionsRow,
) error {
	uniq := uniqueNonEmptySorted(qids)
	if len(uniq) == 0 {
		return nil
	}
	countsRows, err := qtx.QuestionUsageCounts(ctx, uniq)
	if err != nil {
		return err
	}
	counts := make(map[string]int32, len(countsRows))
	for _, r := range countsRows {
		counts[r.QuestionID] = r.Uses
	}
	for _, qid := range uniq {
		q, ok := prelocked[qid]
		if !ok {
			continue
		}
		nextCnt := counts[qid]
		if nextCnt != q.UsageCount {
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID:         qid,
				UsageCount: nextCnt,
				UpdatedAt:  nextUpdatedAt(stamp, q.UpdatedAt),
			}); err != nil {
				return err
			}
		}
	}
	return nil
}
