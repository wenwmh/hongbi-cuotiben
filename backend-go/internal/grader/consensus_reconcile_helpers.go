package grader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func loadBatchConsensusReturnStateTx(ctx context.Context, tx pgx.Tx, batchID string, hasAssignment *bool) (map[string]bool, error) {
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM assignments WHERE batch_id = $1)`, batchID).Scan(hasAssignment); err != nil {
		return nil, err
	}
	returnedSubs := make(map[string]bool)
	if !*hasAssignment {
		return returnedSubs, nil
	}
	retRows, rErr := tx.Query(ctx, `
		SELECT asub.submission_id
		FROM assignments a
		JOIN assignment_submissions asub ON asub.assignment_id = a.id
		WHERE a.batch_id = $1 AND asub.state = 'returned' AND asub.submission_id IS NOT NULL`, batchID)
	if rErr != nil {
		return nil, rErr
	}
	defer retRows.Close()
	for retRows.Next() {
		var rsid string
		if sErr := retRows.Scan(&rsid); sErr != nil {
			return nil, sErr
		}
		returnedSubs[rsid] = true
	}
	return returnedSubs, retRows.Err()
}

func finalizeConsensusReconcile(
	ctx context.Context,
	deps *WorkerDeps,
	oldExportKeys, retiredFigs, retiredCorrs []string,
	slicesToCrop []pendingConsensusSlice,
	recalledEvents []BatchEventPayload,
) {
	if deps.Store != nil {
		for _, k := range uniqueStrings(oldExportKeys) {
			_ = deps.Store.Delete(ctx, k)
		}
	}
	CleanupRetiredAssets(ctx, deps.Pool, deps.Store, retiredFigs, retiredCorrs)
	cropConsensusSlices(ctx, deps, slicesToCrop)
	for _, ev := range recalledEvents {
		_ = PublishBatchEvent(ctx, deps.Pool, ev)
	}
}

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
	Row             *consensusRowSnap
	Prompts         []string
	FocusPartNos    []string
	ConsensusGroups []ConsensusGroupSummary
}

func buildConsensusGroupSummary(batchID, slotID, qNorm, partNorm, partNo, canonKey string, grp []consensusObs, peerCount int) ConsensusGroupSummary {
	scope := "q:" + qNorm
	if sid := strings.TrimSpace(slotID); sid != "" {
		scope = "slot:" + sid
	}
	if partNorm != "" {
		scope += "|p:" + partNorm
	}
	rawKey := fmt.Sprintf("cg:%s|%s|%s", batchID, scope, canonKey)
	groupKey := rawKey
	if len(groupKey) > 160 {
		sum := sha256.Sum256([]byte(rawKey))
		groupKey = TruncateRunes(fmt.Sprintf("cg:%s|%s|", batchID, scope), 120) + hex.EncodeToString(sum[:16])
	}
	bestAns := ""
	for _, ob := range grp {
		cand := strings.TrimSpace(ob.RawAns)
		if cand == "" {
			continue
		}
		if bestAns == "" || len([]rune(cand)) < len([]rune(bestAns)) || (len([]rune(cand)) == len([]rune(bestAns)) && cand < bestAns) {
			bestAns = cand
		}
	}
	if bestAns == "" {
		bestAns = canonKey
	}
	return ConsensusGroupSummary{
		ConsensusGroupKey: groupKey,
		CanonicalAnswer:   TruncateRunes(bestAns, 120),
		PeerCount:         peerCount,
		PartNo:            partNo,
	}
}

func mergeConsensusGroups(existing, incoming []ConsensusGroupSummary) []ConsensusGroupSummary {
	byKey := make(map[string]ConsensusGroupSummary, len(existing)+len(incoming))
	for _, g := range existing {
		if g.ConsensusGroupKey != "" {
			byKey[g.ConsensusGroupKey] = g
		}
	}
	for _, g := range incoming {
		if g.ConsensusGroupKey == "" {
			continue
		}
		if prev, ok := byKey[g.ConsensusGroupKey]; !ok || g.PeerCount > prev.PeerCount {
			byKey[g.ConsensusGroupKey] = g
		}
	}
	out := make([]ConsensusGroupSummary, 0, len(byKey))
	for _, g := range byKey {
		out = append(out, g)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].PeerCount != out[j].PeerCount {
			return out[i].PeerCount > out[j].PeerCount
		}
		return out[i].ConsensusGroupKey < out[j].ConsensusGroupKey
	})
	return out
}

func applyConsensusGroupsToEvidence(ev *ReviewEvidence, groups []ConsensusGroupSummary) {
	if ev == nil || len(groups) == 0 {
		return
	}
	merged := mergeConsensusGroups(ev.ConsensusGroups, groups)
	if len(merged) == 0 {
		return
	}
	ev.ConsensusGroups = merged
	ev.ConsensusGroupKey = merged[0].ConsensusGroupKey
	ev.CanonicalAnswer = merged[0].CanonicalAnswer
	ev.PeerCount = merged[0].PeerCount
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
	questionIDSet := make(map[string]bool)
	var slotLookupIDs []string
	for _, r := range recalledRows {
		rowByID[r.ID] = r
		if r.QuestionID != nil && *r.QuestionID != "" {
			questionIDSet[*r.QuestionID] = true
		}
		if sid := firstNonEmpty(derefStr(r.PaperQuestionID), derefStr(r.PaperItemID)); sid != "" {
			slotLookupIDs = append(slotLookupIDs, sid)
		}
	}
	if len(slotLookupIDs) > 0 {
		sRows, sErr := q.DB().Query(ctx, `SELECT question_id FROM paper_items WHERE id = ANY($1::text[]) AND question_id <> ''`, uniqueStrings(slotLookupIDs))
		if sErr != nil {
			return nil, nil, sErr
		}
		for sRows.Next() {
			var qid string
			if sErr = sRows.Scan(&qid); sErr != nil {
				sRows.Close()
				return nil, nil, sErr
			}
			questionIDSet[qid] = true
		}
		if sErr = sRows.Err(); sErr != nil {
			sRows.Close()
			return nil, nil, sErr
		}
		sRows.Close()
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
	recalledQIDs := make([]string, 0, len(questionIDSet))
	for qid := range questionIDSet {
		recalledQIDs = append(recalledQIDs, qid)
	}
	for _, sid := range studentIDs {
		// Pre-lock ALL student mistakes tied either to recalledResultIDs OR to any effective question_id
		// so SyncMistakeTx never dynamically acquires out-of-order FOR UPDATE locks on #13 mistakes.
		sRows, serr := q.DB().Query(ctx, `
			WITH matched AS (
				SELECT id, question_id
				FROM mistakes
				WHERE owner_id = $1
				  AND (question_result_id = ANY($2::text[])
				       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(history_result_ids, '[]'::jsonb)) h(rid) WHERE h.rid = ANY($2::text[]))
				       OR (cardinality($3::text[]) > 0 AND question_id = ANY($3::text[])))
			)
			SELECT m.id
			FROM mistakes m
			WHERE m.owner_id = $1
			  AND (m.id IN (SELECT id FROM matched)
			       OR (m.question_id IS NOT NULL AND m.question_id IN (SELECT question_id FROM matched WHERE question_id IS NOT NULL)))`,
			sid, recalledResultIDs, recalledQIDs,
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
		WHERE (
			b.published = false
			OR EXISTS (
				SELECT 1
				FROM assignments a
				JOIN assignment_submissions asub ON asub.assignment_id = a.id
				WHERE a.batch_id = b.id
				  AND asub.state <> 'returned'
			)
		)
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

func enrichConsensusReviewEvidence(ev *ReviewEvidence, std *StandardItem, sn *consensusRowSnap) {
	if ev == nil {
		return
	}
	if std != nil {
		if len(ev.Rubric) == 0 {
			ev.Rubric = std.Rubric
		}
		if len(ev.Parts) == 0 {
			ev.Parts = std.Parts
		}
		if ev.QuestionKind == "" && std.Kind != "" {
			ev.QuestionKind = std.Kind
		}
	}
	if sn != nil && isBinaryObjectiveQuestion(std, sn.SelectedOption, hasNonEmptyJSONArr(sn.PartResultsRaw)) {
		ev.BinaryObjective = true
	}
}
