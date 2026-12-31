package grader

import (
	"context"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type consensusRowSnap struct {
	SubID             string
	PageCount         int32
	RenderedPageSetID *string
	ResultID          string
	PaperSlotID       string
	QuestionNo        string
	Page              int32
	AnchorY           *float64
	Verdict           string
	Score             *float64
	MaxScore          float64
	Status            string
	StudentAnswer     string
	SelectedOption    *string
	AnswerRegionsRaw  []byte
	AnswerSliceKey    *string
	PartResultsRaw    []byte
	TeacherOverridden bool
	ReviewEvidenceRaw []byte
}

type consensusObs struct {
	Row      *consensusRowSnap
	PartNo   string
	RawAns   string
	CanonKey string
	Verdict  string
	Score    *float64
	MaxScore float64
}

type consensusRecallPlan struct {
	Row          *consensusRowSnap
	Prompts      []string
	FocusPartNos []string
}

type pendingConsensusSlice struct {
	SubID             string
	PageCount         int32
	RenderedPageSetID *string
	ResultID          string
	QuestionNo        string
	Page              int
	AnchorY           *float64
	Regions           []AnswerRegion
}

// withdrawRecalledMistakesTx executes Phase 2 (#12 users -> #13 mistakes, COLLATE "C" ASC)
// inside ReconcileBatchConsensus to immediately delete/roll back any teacher or student
// mistakes rows tied to results recalled from status='ok' back to 'needs_review'.
func withdrawRecalledMistakesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	batchOwnerID string,
	lockedSubs map[string]sqlcgen.Submission,
	recalledResultIDs []string,
) (retiredFigs []string, retiredCorrs []string, err error) {
	if len(recalledResultIDs) == 0 {
		return nil, nil, nil
	}
	recalledRows, err := q.ListQuestionResultsByIDs(ctx, recalledResultIDs)
	if err != nil {
		return nil, nil, err
	}
	rowByID := make(map[string]sqlcgen.QuestionResult, len(recalledRows))
	for _, r := range recalledRows {
		rowByID[r.ID] = r
	}

	studentIDSet := make(map[string]bool)
	for _, r := range recalledRows {
		if sub, ok := lockedSubs[r.SubmissionID]; ok && sub.StudentID != nil && *sub.StudentID != "" {
			studentIDSet[*sub.StudentID] = true
		}
	}
	studentIDs := make([]string, 0, len(studentIDSet))
	for sid := range studentIDSet {
		studentIDs = append(studentIDs, sid)
	}
	sort.Strings(studentIDs)
	for _, sid := range studentIDs {
		if _, lerr := q.LockUserByID(ctx, sid); lerr != nil && !db.IsNotFound(lerr) {
			return nil, nil, lerr
		}
	}

	ownerMistakes, err := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
		OwnerID: batchOwnerID, Column2: recalledResultIDs,
	})
	if err != nil {
		return nil, nil, err
	}
	mistakeIDSet := make(map[string]bool, len(ownerMistakes))
	for _, m := range ownerMistakes {
		mistakeIDSet[m.ID] = true
	}
	for _, sid := range studentIDs {
		sRows, serr := q.DB().Query(ctx, `
			SELECT id FROM mistakes
			WHERE owner_id = $1
			  AND (question_result_id = ANY($2::text[])
			       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(history_result_ids, '[]'::jsonb)) h(rid) WHERE h.rid = ANY($2::text[])))`,
			sid, recalledResultIDs,
		)
		if serr != nil {
			return nil, nil, serr
		}
		for sRows.Next() {
			var mid string
			if serr = sRows.Scan(&mid); serr != nil {
				sRows.Close()
				return nil, nil, serr
			}
			mistakeIDSet[mid] = true
		}
		if serr = sRows.Err(); serr != nil {
			sRows.Close()
			return nil, nil, serr
		}
		sRows.Close()
	}
	mids := make([]string, 0, len(mistakeIDSet))
	for mid := range mistakeIDSet {
		mids = append(mids, mid)
	}
	sort.Strings(mids)
	for _, mid := range mids {
		if _, lerr := q.LockMistakeByID(ctx, mid); lerr != nil && !db.IsNotFound(lerr) {
			return nil, nil, lerr
		}
	}

	for _, rid := range recalledResultIDs {
		r, ok := rowByID[rid]
		if !ok {
			continue
		}
		syncOut, serr := SyncMistakeTx(ctx, q, batchOwnerID, r, nil, false, nil, false)
		if serr != nil {
			return nil, nil, serr
		}
		retiredFigs = append(retiredFigs, syncOut.RetiredFigureKeys...)
		retiredCorrs = append(retiredCorrs, syncOut.RetiredCorrectionKeys...)
		if sub, hasSub := lockedSubs[r.SubmissionID]; hasSub && sub.StudentID != nil && *sub.StudentID != "" {
			stuOut, stuErr := SyncMistakeTx(ctx, q, *sub.StudentID, r, nil, false, nil, true)
			if stuErr != nil {
				return nil, nil, stuErr
			}
			retiredFigs = append(retiredFigs, stuOut.RetiredFigureKeys...)
			retiredCorrs = append(retiredCorrs, stuOut.RetiredCorrectionKeys...)
		}
	}
	return retiredFigs, retiredCorrs, nil
}

func cropConsensusSlices(ctx context.Context, deps *WorkerDeps, slicesToCrop []pendingConsensusSlice) {
	if deps == nil || deps.PyTools == nil || deps.Store == nil {
		return
	}
	for _, sc := range slicesToCrop {
		setID := submissionSetID(sc.SubID, sc.RenderedPageSetID)
		pageKeys := make(map[int]string, max(1, int(sc.PageCount)))
		for p := 1; p <= int(max(1, sc.PageCount)); p++ {
			pageKeys[p] = SubmissionPageKey(setID, p, "full")
		}
		sliceKey := BuildAnswerSliceKey(sc.SubID, sc.QuestionNo)
		if ok, cerr := CropAnswerSliceZeroCopy(ctx, deps.PyTools, deps.Store, deps.WorkDir, pageKeys, sc.Regions, sc.Page, sc.AnchorY, sliceKey, deps.Logger); cerr == nil && ok {
			_, _ = deps.Pool.Exec(ctx, `UPDATE question_results SET answer_slice_key = $2 WHERE id = $1 AND answer_slice_key IS NULL`, sc.ResultID, sliceKey)
		}
	}
}

// ReconcileUnpublishedBatchesConsensus sweeps all unpublished batches with >= 2 settled submissions
// on startup so legacy split verdicts are recalled and premature mistakes rows are withdrawn automatically.
func ReconcileUnpublishedBatchesConsensus(ctx context.Context, deps *WorkerDeps) error {
	if deps == nil || deps.Pool == nil {
		return nil
	}
	rows, err := deps.Pool.Query(ctx, `
		SELECT b.id
		FROM batches b
		WHERE b.published = false
		  AND (SELECT count(*) FROM submissions s WHERE s.batch_id = b.id AND s.status = 'done') >= 2
		ORDER BY b.created_at DESC`)
	if err != nil {
		return err
	}
	var batchIDs []string
	for rows.Next() {
		var id string
		if serr := rows.Scan(&id); serr != nil {
			rows.Close()
			return serr
		}
		batchIDs = append(batchIDs, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, bid := range batchIDs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if rerr := ReconcileBatchConsensus(ctx, deps, bid); rerr != nil && deps.Logger != nil {
			deps.Logger.Warn("startup batch consensus reconcile failed", "batchId", bid, "err", rerr)
		}
	}
	return nil
}
