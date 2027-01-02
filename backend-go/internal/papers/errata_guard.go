package papers

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

const (
	errataContractBlockedMsg   = "当前题目关联的试卷已存在批改结果、在线作业或已发布成绩，原位勘误仅允许修订题干、配图、考点或参考答案解析；修改分值、题号、题型或小问结构请另存为独立变式（fork_variant）"
	sortPaperBlockedMsg        = "当前试卷已存在批改结果、在线作业或已发布成绩，无法调整题目顺序；请另组新卷调整顺序"
	splitPaperBlockedMsg       = "当前试卷或所选题目已存在批改结果、错题记录、在线作业或已发布成绩，无法直接拆分题目。请新建试卷或在无历史答卷/错题的新版本中再拆分题目。"
	addPaperQuestionBlockedMsg = "当前试卷已存在已发布批次、在线作业、批改结果或错题记录，无法直接加题；请另组新卷后再增补题目。"
)

type errataLockedState struct {
	batchesByPaper map[string][]sqlcgen.ListBatchesByPaperIDRow
	asgnsByBatch   map[string][]sqlcgen.LockAssignmentsByBatchIDsRow
	subsByBatch    map[string][]sqlcgen.LockSubmissionsByBatchIDsRow
}

func lockErrataPapersQuestionAndBatchesTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	questionID string,
	extraPaperIDs []string,
) (*sqlcgen.LockQuestionsByIDsRow, map[string]sqlcgen.Paper, errataLockedState, error) {
	var preLinked []string
	if questionID != "" {
		var err error
		preLinked, err = qtx.ListLinkedPaperIDsForQuestion(ctx, questionID)
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
	}
	allPIDs := uniqueNonEmptySorted(append(append([]string(nil), extraPaperIDs...), preLinked...))

	preBatches, err := listBatchesByPaperIDsTx(ctx, tx, allPIDs)
	if err != nil {
		return nil, nil, errataLockedState{}, err
	}
	knownBatchIDs := make(map[string]bool, len(preBatches))
	batchIDs := make([]string, 0, len(preBatches))
	for _, b := range preBatches {
		knownBatchIDs[b.ID] = true
		batchIDs = append(batchIDs, b.ID)
	}
	batchIDs = uniqueNonEmptySorted(batchIDs)
	if len(batchIDs) > 0 {
		if _, err := qtx.LockBatchesByIDs(ctx, batchIDs); err != nil {
			return nil, nil, errataLockedState{}, err
		}
	}

	lockedPapers := make(map[string]sqlcgen.Paper, len(allPIDs))
	if len(allPIDs) > 0 {
		rows, err := qtx.LockPapersByIDs(ctx, allPIDs)
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
		for _, p := range rows {
			lockedPapers[p.ID] = p
		}
	}

	var livePoolQ *sqlcgen.LockQuestionsByIDsRow
	if questionID != "" {
		qs, err := qtx.LockQuestionsByIDs(ctx, []string{questionID})
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
		if len(qs) > 0 {
			livePoolQ = &qs[0]
		}
		postLinked, err := qtx.ListLinkedPaperIDsForQuestion(ctx, questionID)
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
		for _, pid := range postLinked {
			if _, ok := lockedPapers[pid]; !ok {
				return nil, nil, errataLockedState{}, errLockOrderRetry
			}
		}
	}

	postBatches, err := listBatchesByPaperIDsTx(ctx, tx, allPIDs)
	if err != nil {
		return nil, nil, errataLockedState{}, err
	}
	state := errataLockedState{
		batchesByPaper: make(map[string][]sqlcgen.ListBatchesByPaperIDRow, len(allPIDs)),
		asgnsByBatch:   make(map[string][]sqlcgen.LockAssignmentsByBatchIDsRow),
		subsByBatch:    make(map[string][]sqlcgen.LockSubmissionsByBatchIDsRow),
	}
	for _, b := range postBatches {
		if !knownBatchIDs[b.ID] {
			return nil, nil, errataLockedState{}, errLockOrderRetry
		}
		if b.PaperID != nil {
			state.batchesByPaper[*b.PaperID] = append(state.batchesByPaper[*b.PaperID], b)
		}
	}
	if len(batchIDs) > 0 {
		asgns, err := qtx.LockAssignmentsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
		for _, a := range asgns {
			state.asgnsByBatch[a.BatchID] = append(state.asgnsByBatch[a.BatchID], a)
		}
		subs, err := qtx.LockSubmissionsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return nil, nil, errataLockedState{}, err
		}
		for _, sub := range subs {
			state.subsByBatch[sub.BatchID] = append(state.subsByBatch[sub.BatchID], sub)
		}
	}
	return livePoolQ, lockedPapers, state, nil
}

func listBatchesByPaperIDsTx(ctx context.Context, tx pgx.Tx, paperIDs []string) ([]sqlcgen.ListBatchesByPaperIDRow, error) {
	if len(paperIDs) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx, `
		SELECT id, owner_id, paper_id, published
		FROM batches
		WHERE paper_id = ANY($1::text[])
		ORDER BY id COLLATE "C" ASC`, paperIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []sqlcgen.ListBatchesByPaperIDRow
	for rows.Next() {
		var r sqlcgen.ListBatchesByPaperIDRow
		if err := rows.Scan(&r.ID, &r.OwnerID, &r.PaperID, &r.Published); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func effectivePartKind(k string) string {
	if strings.TrimSpace(k) == "" {
		return "written"
	}
	return strings.TrimSpace(k)
}

func partsScoringStructureEqual(a, b []QuestionPart) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].ID != b[i].ID ||
			strings.TrimSpace(a[i].PartNo) != strings.TrimSpace(b[i].PartNo) ||
			effectivePartKind(a[i].Kind) != effectivePartKind(b[i].Kind) ||
			roundCents(a[i].MaxScore) != roundCents(b[i].MaxScore) {
			return false
		}
	}
	return true
}

func partScoreOverridesEqual(a, b map[string]float64) bool {
	if len(a) != len(b) {
		return false
	}
	for k, va := range a {
		vb, ok := b[k]
		if !ok || roundCents(va) != roundCents(vb) {
			return false
		}
	}
	return true
}

func checkErrataScoringContractTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	pid string,
	old sqlcgen.LockPaperQuestionsByIDsRow,
	livePoolQ *sqlcgen.LockQuestionsByIDsRow,
	lockedPapers map[string]sqlcgen.Paper,
	state errataLockedState,
	baseKind string,
	baseParts []QuestionPart,
	nextNo, nextKind string,
	nextSlotMax, nextPoolDefMax float64,
	nextSlotOver map[string]float64,
	nextPoolParts []QuestionPart,
) error {
	poolContractChanged := nextKind != baseKind ||
		!partsScoringStructureEqual(baseParts, nextPoolParts) ||
		(livePoolQ != nil && roundCents(nextPoolDefMax) != roundCents(livePoolQ.DefaultMaxScore))
	slotContractChanged := strings.TrimSpace(nextNo) != strings.TrimSpace(old.No) ||
		roundCents(nextSlotMax) != roundCents(old.MaxScore) ||
		!partScoreOverridesEqual(nextSlotOver, parsePartScoreOverrideMap(old.PartScoresOverride))
	if !poolContractChanged && !slotContractChanged {
		return nil
	}

	var targetPIDs []string
	var checkQuestionID string
	if poolContractChanged {
		for k := range lockedPapers {
			targetPIDs = append(targetPIDs, k)
		}
		targetPIDs = uniqueNonEmptySorted(targetPIDs)
		if livePoolQ != nil {
			checkQuestionID = livePoolQ.ID
		}
	} else {
		targetPIDs = []string{pid}
	}
	return assertPapersNoScoringHistoryTx(ctx, tx, qtx, targetPIDs, checkQuestionID, state, errataContractBlockedMsg)
}

func assertPapersNoScoringHistoryTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	paperIDs []string,
	questionID string,
	state errataLockedState,
	blockedMsg string,
) error {
	var asgnIDs []string
	for _, pid := range paperIDs {
		for _, b := range state.batchesByPaper[pid] {
			if b.Published {
				return errConflict(blockedMsg)
			}
			for _, a := range state.asgnsByBatch[b.ID] {
				if a.Status == "open" {
					return errConflict(blockedMsg)
				}
				asgnIDs = append(asgnIDs, a.ID)
			}
			for _, sub := range state.subsByBatch[b.ID] {
				if sub.Status == "queued" || sub.Status == "grading" {
					return errConflict(blockedMsg)
				}
			}
		}
	}
	if len(asgnIDs) > 0 {
		cnt, err := qtx.CountAssignmentSubmissionsByAssignmentIDs(ctx, uniqueNonEmptySorted(asgnIDs))
		if err != nil {
			return err
		}
		if cnt.TotalCount > 0 {
			return errConflict(blockedMsg)
		}
	}
	var hasResults bool
	if err := tx.QueryRow(ctx, `
		SELECT (
			EXISTS (
				SELECT 1 FROM question_results qr
				JOIN paper_items pi ON pi.id = COALESCE(qr.paper_item_id, qr.paper_question_id)
				WHERE pi.paper_id = ANY($1::text[])
			)
			OR ($2::text <> '' AND EXISTS (
				SELECT 1 FROM question_results qr2
				WHERE qr2.question_id = $2
			))
		)::boolean`, paperIDs, questionID).Scan(&hasResults); err != nil {
		return err
	}
	if hasResults {
		return errConflict(blockedMsg)
	}
	return nil
}

func guardPaperSortTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	livePaper sqlcgen.Paper,
	batches []sqlcgen.ListBatchesByPaperIDRow,
) error {
	if err := assertPaperIdleTx(ctx, qtx, livePaper, batches, sortPaperBlockedMsg); err != nil {
		return err
	}
	if len(batches) > 0 {
		batchIDs := make([]string, len(batches))
		for i, b := range batches {
			batchIDs[i] = b.ID
		}
		var hasOnlineSubs bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM assignment_submissions asub
				JOIN assignments a ON a.id = asub.assignment_id
				WHERE a.batch_id = ANY($1::text[])
			)::boolean`, batchIDs).Scan(&hasOnlineSubs); err != nil {
			return err
		}
		if hasOnlineSubs {
			return errConflict(sortPaperBlockedMsg)
		}
	}
	if _, err := qtx.LockPaperItemsByPaper(ctx, sqlcgen.LockPaperItemsByPaperParams{PaperID: livePaper.ID, Column2: ""}); err != nil {
		return err
	}
	var hasResults bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM question_results qr
			JOIN paper_items pi ON pi.id = COALESCE(qr.paper_item_id, qr.paper_question_id)
			WHERE pi.paper_id = $1
		)::boolean`, livePaper.ID).Scan(&hasResults); err != nil {
		return err
	}
	if hasResults {
		return errConflict(sortPaperBlockedMsg)
	}
	return nil
}

// assertPaperBatchesNoHistoryTx enforces tables #6/#7 locks and rejects papers with
// published batches, active/historical online assignments, done submissions, or results.
func assertPaperBatchesNoHistoryTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	livePaper sqlcgen.Paper,
	batches []sqlcgen.ListBatchesByPaperIDRow,
	blockedMsg string,
) error {
	if err := assertPaperIdleTx(ctx, qtx, livePaper, batches, blockedMsg); err != nil {
		return err
	}
	if len(batches) == 0 {
		return nil
	}
	batchIDs := make([]string, len(batches))
	for i, b := range batches {
		batchIDs[i] = b.ID
	}
	var hasBatchHistory bool
	if err := tx.QueryRow(ctx, `
		SELECT (
			EXISTS (
				SELECT 1 FROM submissions s
				WHERE s.batch_id = ANY($1::text[]) AND s.status = 'done'
			)
			OR EXISTS (
				SELECT 1 FROM assignment_submissions asub
				JOIN assignments a ON a.id = asub.assignment_id
				WHERE a.batch_id = ANY($1::text[])
			)
			OR EXISTS (
				SELECT 1 FROM question_results qr
				JOIN submissions s ON s.id = qr.submission_id
				WHERE s.batch_id = ANY($1::text[])
			)
		)::boolean`, batchIDs).Scan(&hasBatchHistory); err != nil {
		return err
	}
	if hasBatchHistory {
		return errConflict(blockedMsg)
	}
	return nil
}

// assertLockedSlotsNoHistoryTx checks question_results & mistakes history for locked paper_items
// and (optionally) a target pool question ID after table #10 locks have been acquired.
func assertLockedSlotsNoHistoryTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	slotIDs []string,
	questionID string,
	blockedMsg string,
) error {
	if uniqSlots := uniqueNonEmptySorted(slotIDs); len(uniqSlots) > 0 {
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: uniqSlots,
			Column2: uniqSlots,
		})
		if err != nil {
			return err
		}
		if hist.HasResults || hist.HasMistakes {
			return errConflict(blockedMsg)
		}
	}
	if qid := strings.TrimSpace(questionID); qid != "" {
		qHist, err := qtx.CheckQuestionHistory(ctx, &qid)
		if err != nil {
			return err
		}
		if qHist.HasResults || qHist.HasMistakes {
			return errConflict(blockedMsg)
		}
	}
	return nil
}
