package pool

import (
	"context"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

const poolErrataContractBlockedMsg = "该题目关联的试卷已存在批改结果、在线作业或已发布成绩，原位勘误仅允许修订题干、配图、考点或参考答案解析；修改分值、题型或小问结构请另存为独立变式（fork_variant）"

type poolErrataLocks struct {
	batches     []sqlcgen.LockBatchesByIDsRow
	assignments []sqlcgen.LockAssignmentsByIDsRow
	submissions []sqlcgen.LockSubmissionsByIDsRow
}

func lockPoolErrataContextTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	preID string,
) (map[string]sqlcgen.LockPaperByIDRow, map[string]struct{}, []string, error) {
	prePaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, preID)
	if err != nil {
		return nil, nil, nil, err
	}
	paperIDs := sortedUnique(prePaperIDs)
	knownBatches := make(map[string]struct{})
	var batchIDs []string
	if len(paperIDs) > 0 {
		preBatches, err := qtx.BatchBatchesByPaperIDs(ctx, paperIDs)
		if err != nil {
			return nil, nil, nil, err
		}
		for _, b := range preBatches {
			knownBatches[b.ID] = struct{}{}
			batchIDs = append(batchIDs, b.ID)
		}
		batchIDs = sortedUnique(batchIDs)
		if len(batchIDs) > 0 {
			if _, err := qtx.LockBatchesByIDs(ctx, batchIDs); err != nil {
				return nil, nil, nil, err
			}
		}
	}

	lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow, len(paperIDs))
	for _, pid := range paperIDs {
		pRow, err := qtx.LockPaperByID(ctx, pid)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			return nil, nil, nil, err
		}
		lockedPapers[pid] = pRow
	}
	return lockedPapers, knownBatches, batchIDs, nil
}

func verifyAndLockPoolErrataDownstreamTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	questionID string,
	lockedPapers map[string]sqlcgen.LockPaperByIDRow,
	knownBatches map[string]struct{},
	batchIDs []string,
) (poolErrataLocks, error) {
	postPaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, questionID)
	if err != nil {
		return poolErrataLocks{}, err
	}
	for _, pid := range postPaperIDs {
		if _, ok := lockedPapers[pid]; !ok {
			return poolErrataLocks{}, errLockOrderRetry
		}
	}
	var out poolErrataLocks
	if len(postPaperIDs) > 0 {
		postBatches, err := qtx.BatchBatchesByPaperIDs(ctx, sortedUnique(postPaperIDs))
		if err != nil {
			return poolErrataLocks{}, err
		}
		for _, b := range postBatches {
			if _, ok := knownBatches[b.ID]; !ok {
				return poolErrataLocks{}, errLockOrderRetry
			}
		}
	}
	if len(batchIDs) > 0 {
		lockedBatches, err := qtx.LockBatchesByIDs(ctx, batchIDs)
		if err != nil {
			return poolErrataLocks{}, err
		}
		out.batches = lockedBatches

		asgns, err := qtx.BatchAssignmentsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return poolErrataLocks{}, err
		}
		if len(asgns) > 0 {
			asgnIDs := make([]string, len(asgns))
			for i, a := range asgns {
				asgnIDs[i] = a.ID
			}
			lockedAsgns, err := qtx.LockAssignmentsByIDs(ctx, sortedUnique(asgnIDs))
			if err != nil {
				return poolErrataLocks{}, err
			}
			out.assignments = lockedAsgns
		}

		subIDs, err := qtx.ListSubmissionIDsByBatchIDs(ctx, batchIDs)
		if err != nil {
			return poolErrataLocks{}, err
		}
		if len(subIDs) > 0 {
			lockedSubs, err := qtx.LockSubmissionsByIDs(ctx, sortedUnique(subIDs))
			if err != nil {
				return poolErrataLocks{}, err
			}
			out.submissions = lockedSubs
		}
	}
	return out, nil
}

func effectivePoolPartKind(k string) string {
	if strings.TrimSpace(k) == "" {
		return "written"
	}
	return strings.TrimSpace(k)
}

func poolPartsScoringStructureEqual(a, b []QuestionPart) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].ID != b[i].ID ||
			strings.TrimSpace(a[i].PartNo) != strings.TrimSpace(b[i].PartNo) ||
			effectivePoolPartKind(a[i].Kind) != effectivePoolPartKind(b[i].Kind) ||
			int(math.Round(a[i].MaxScore*100)) != int(math.Round(b[i].MaxScore*100)) {
			return false
		}
	}
	return true
}

func guardPoolErrataScoringContractTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.LockQuestionByIDRow,
	liveParts []QuestionPart,
	nextKind string,
	nextDefaultMax float64,
	nextParts []QuestionPart,
	lockedPapers map[string]sqlcgen.LockPaperByIDRow,
	locks poolErrataLocks,
) error {
	changed := nextKind != live.Kind ||
		int(math.Round(nextDefaultMax*100)) != int(math.Round(live.DefaultMaxScore*100)) ||
		!poolPartsScoringStructureEqual(liveParts, nextParts)
	if !changed {
		return nil
	}
	for _, b := range locks.batches {
		if b.Published {
			return errConflict(poolErrataContractBlockedMsg)
		}
	}
	for _, a := range locks.assignments {
		if a.Status == "open" {
			return errConflict(poolErrataContractBlockedMsg)
		}
		st, err := qtx.HasAssignmentSubStates(ctx, a.ID)
		if err != nil {
			return err
		}
		if st.HasAny {
			return errConflict(poolErrataContractBlockedMsg)
		}
	}
	for _, sub := range locks.submissions {
		if sub.Status == "queued" || sub.Status == "grading" {
			return errConflict(poolErrataContractBlockedMsg)
		}
	}
	paperIDs := make([]string, 0, len(lockedPapers))
	for pid := range lockedPapers {
		paperIDs = append(paperIDs, pid)
	}
	var hasResults bool
	if err := tx.QueryRow(ctx, `
		SELECT (
			EXISTS (SELECT 1 FROM question_results qr WHERE qr.question_id = $1)
			OR (cardinality($2::text[]) > 0 AND EXISTS (
				SELECT 1 FROM question_results qr2
				JOIN paper_items pi ON pi.id = COALESCE(qr2.paper_item_id, qr2.paper_question_id)
				WHERE pi.paper_id = ANY($2::text[])
			))
		)::boolean`, live.ID, sortedUnique(paperIDs)).Scan(&hasResults); err != nil {
		return err
	}
	if hasResults {
		return errConflict(poolErrataContractBlockedMsg)
	}
	return nil
}
