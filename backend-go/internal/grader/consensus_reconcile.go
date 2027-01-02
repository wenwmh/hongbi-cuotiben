package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// ReconcileBatchConsensus enforces cross-submission grading consistency across settled submissions
// of a batch: identical canonical answers with conflicting verdicts/scores (or cohort-majority answers
// contradicting an unverified AI draft standard) are recalled to needs_review for teacher arbitration.
func ReconcileBatchConsensus(ctx context.Context, deps *WorkerDeps, batchID string) error {
	if deps == nil || deps.Pool == nil || strings.TrimSpace(batchID) == "" {
		return nil
	}
	var recalledEvents []BatchEventPayload
	var slicesToCrop []pendingConsensusSlice
	var retiredFigs, retiredCorrs, oldExportKeys []string

	err := runTxWithLockRetry(ctx, deps.Pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		recalledEvents = nil
		slicesToCrop = nil
		retiredFigs = nil
		retiredCorrs = nil
		oldExportKeys = nil

		b, err := q.LockBatchByID(ctx, batchID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		var hasAssignment bool
		returnedSubs, err := loadBatchConsensusReturnStateTx(ctx, tx, batchID, &hasAssignment)
		if err != nil {
			return err
		}
		// Offline published batches have already released settled grades to students; never mutate retroactively.
		if b.Published && !hasAssignment {
			return nil
		}
		liveFormal := hasFormalPaperRead(ctx, q, b.PaperID)
		standards, err := loadBatchStandards(ctx, q, b, liveFormal)
		if err != nil {
			return err
		}
		stdBySlotID := make(map[string]*StandardItem, len(standards))
		stdByNorm := make(map[string]*StandardItem, len(standards))
		normCollided := make(map[string]bool)
		for i := range standards {
			if standards[i].PaperItemID != "" {
				stdBySlotID[standards[i].PaperItemID] = &standards[i]
			}
			nk := NormalizeQuestionNo(standards[i].No)
			if _, exists := stdByNorm[nk]; exists {
				normCollided[nk] = true
				delete(stdByNorm, nk)
			} else if !normCollided[nk] {
				stdByNorm[nk] = &standards[i]
			}
		}
		resolveStd := func(slotID, qNorm string) *StandardItem {
			if slotID != "" {
				if s := stdBySlotID[slotID]; s != nil {
					return s
				}
			}
			return stdByNorm[qNorm]
		}

		rows, err := tx.Query(ctx, `
			SELECT s.id, s.page_count, s.rendered_page_set_id,
			       r.id, coalesce(r.paper_item_id, r.paper_question_id, ''), r.question_no,
			       r.page, r.anchor_y, r.verdict, r.score, r.max_score,
			       r.status, r.student_answer_latex, r.selected_option, r.answer_regions,
			       r.answer_slice_key, r.part_results, r.teacher_overridden, r.review_evidence
			FROM submissions s
			JOIN question_results r ON r.submission_id = s.id
			WHERE s.batch_id = $1 AND s.status = 'done' AND r.status <> 'regrading'
			ORDER BY s.id COLLATE "C" ASC, r.id COLLATE "C" ASC`, batchID)
		if err != nil {
			return err
		}
		var snaps []consensusRowSnap
		distinctSnapSubs := make(map[string]bool)
		for rows.Next() {
			var sn consensusRowSnap
			if err := rows.Scan(
				&sn.SubID, &sn.PageCount, &sn.RenderedPageSetID,
				&sn.ResultID, &sn.PaperSlotID, &sn.QuestionNo,
				&sn.Page, &sn.AnchorY, &sn.Verdict, &sn.Score, &sn.MaxScore,
				&sn.Status, &sn.StudentAnswer, &sn.SelectedOption, &sn.AnswerRegionsRaw,
				&sn.AnswerSliceKey, &sn.PartResultsRaw, &sn.TeacherOverridden, &sn.ReviewEvidenceRaw,
			); err != nil {
				rows.Close()
				return err
			}
			snaps = append(snaps, sn)
			distinctSnapSubs[sn.SubID] = true
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		if len(distinctSnapSubs) < 2 {
			return nil
		}

		type slotKey struct {
			slotID   string
			qNorm    string
			partNorm string
		}
		obsBySlot := make(map[slotKey][]consensusObs)
		for i := range snaps {
			sn := &snaps[i]
			if IsPlaceholderQuestionNo(sn.QuestionNo) {
				continue
			}
			qNorm := NormalizeQuestionNo(sn.QuestionNo)
			var parts []GradedPartResult
			if len(sn.PartResultsRaw) > 2 {
				_ = json.Unmarshal(sn.PartResultsRaw, &parts)
			}
			if len(parts) > 0 {
				for _, pr := range parts {
					if pr.Verdict == "review" || pr.Verdict == "blank" {
						continue
					}
					ck := CanonConsensusKey(pr.StudentAnswerLatex)
					if ck == "" {
						continue
					}
					sk := slotKey{slotID: sn.PaperSlotID, qNorm: qNorm, partNorm: partSubKey(pr.PartNo)}
					obsBySlot[sk] = append(obsBySlot[sk], consensusObs{
						Row: sn, PartNo: pr.PartNo, RawAns: strings.TrimSpace(pr.StudentAnswerLatex),
						CanonKey: ck, Verdict: pr.Verdict, Score: pr.Score, MaxScore: pr.MaxScore,
					})
				}
				continue
			}
			if sn.Verdict == "review" || sn.Verdict == "blank" {
				continue
			}
			rawAns := strings.TrimSpace(sn.StudentAnswer)
			if sn.SelectedOption != nil && strings.TrimSpace(*sn.SelectedOption) != "" {
				rawAns = strings.TrimSpace(*sn.SelectedOption)
			}
			ck := CanonConsensusKey(rawAns)
			if ck == "" {
				continue
			}
			sk := slotKey{slotID: sn.PaperSlotID, qNorm: qNorm}
			obsBySlot[sk] = append(obsBySlot[sk], consensusObs{
				Row: sn, RawAns: rawAns, CanonKey: ck,
				Verdict: sn.Verdict, Score: sn.Score, MaxScore: sn.MaxScore,
			})
		}

		plans := make(map[string]*consensusRecallPlan)
		addRecall := func(obs consensusObs, prompt string, grpSummary ConsensusGroupSummary) {
			if obs.Row.TeacherOverridden || obs.Row.Status != "ok" || returnedSubs[obs.Row.SubID] {
				return
			}
			pl, ok := plans[obs.Row.ResultID]
			if !ok {
				pl = &consensusRecallPlan{Row: obs.Row}
				plans[obs.Row.ResultID] = pl
			}
			if prompt != "" && !containsStr(pl.Prompts, prompt) {
				pl.Prompts = append(pl.Prompts, prompt)
			}
			if obs.PartNo != "" && !containsStr(pl.FocusPartNos, obs.PartNo) {
				pl.FocusPartNos = append(pl.FocusPartNos, obs.PartNo)
			}
			if grpSummary.ConsensusGroupKey != "" {
				pl.ConsensusGroups = mergeConsensusGroups(pl.ConsensusGroups, []ConsensusGroupSummary{grpSummary})
			}
		}

		countDistinctSubs := func(obs []consensusObs) int {
			seen := make(map[string]bool, len(obs))
			for _, ob := range obs {
				seen[ob.Row.SubID] = true
			}
			return len(seen)
		}

		for sk, list := range obsBySlot {
			if countDistinctSubs(list) < 2 {
				continue
			}
			std := resolveStd(sk.slotID, sk.qNorm)
			atomicObj := sk.partNorm == "" && isAtomicBinaryObjective(std)
			byAns := make(map[string][]consensusObs)
			for _, ob := range list {
				byAns[ob.CanonKey] = append(byAns[ob.CanonKey], ob)
			}

			// Rule C1: Identical canonical answer receiving conflicting verdicts or atomic scores across classmates.
			for ck, grp := range byAns {
				peerCnt := countDistinctSubs(grp)
				if peerCnt < 2 {
					continue
				}
				verdictCnt := make(map[string]int)
				scoreCentsSet := make(map[int64]int)
				goldVerdict := ""
				goldConflict := false
				var goldScoreCents *int64
				for _, ob := range grp {
					verdictCnt[ob.Verdict]++
					if atomicObj && ob.Score != nil {
						scoreCentsSet[ToScoreCents(*ob.Score)]++
					}
					if ob.Row.TeacherOverridden || (returnedSubs[ob.Row.SubID] && ob.Row.Status == "ok") {
						if goldVerdict == "" {
							goldVerdict = ob.Verdict
							if atomicObj && ob.Score != nil {
								c := ToScoreCents(*ob.Score)
								goldScoreCents = &c
							}
						} else if goldVerdict != ob.Verdict {
							goldConflict = true
						}
					}
				}
				hasSplit := len(verdictCnt) > 1 || (atomicObj && len(scoreCentsSet) > 1)
				if !hasSplit {
					continue
				}
				grpSummary := buildConsensusGroupSummary(batchID, sk.slotID, sk.qNorm, sk.partNorm, grp[0].PartNo, ck, grp, peerCnt)
				dispAns := TruncateRunes(firstNonEmpty(grp[0].RawAns, ck), 40)
				prefix := ""
				if grp[0].PartNo != "" {
					prefix = "小问 " + grp[0].PartNo + "："
				}
				prompt := fmt.Sprintf("%s同班 %d 人作答「%s」，判分不一致（正确 %d、半对 %d、错误 %d），请统一裁定",
					prefix, peerCnt, dispAns, verdictCnt["correct"], verdictCnt["partial"], verdictCnt["wrong"])

				if goldVerdict != "" && !goldConflict {
					for _, ob := range grp {
						scoreMismatch := goldScoreCents != nil && ob.Score != nil && ToScoreCents(*ob.Score) != *goldScoreCents
						if ob.Verdict != goldVerdict || scoreMismatch {
							addRecall(ob, prompt, grpSummary)
						}
					}
					continue
				}
				topVerdict, topCnt := "", 0
				for v, c := range verdictCnt {
					if c > topCnt {
						topVerdict, topCnt = v, c
					}
				}
				noStrictMajority := topCnt*2 <= len(grp) || (atomicObj && len(scoreCentsSet) > 1 && len(verdictCnt) == 1)
				hasCorrectPeer := verdictCnt["correct"] > 0
				for _, ob := range grp {
					if noStrictMajority || ob.Verdict != topVerdict || (hasCorrectPeer && ob.Verdict != "correct") {
						addRecall(ob, prompt, grpSummary)
					}
				}
			}

			// Rule C2: Cohort majority (>=4 students & >=40%) contradicts unverified AI DraftStandard (<10% match).
			totalSubs := countDistinctSubs(list)
			if !liveFormal && std != nil && std.AnswerSource != "teacher" && std.AnswerSource != "official" && totalSubs >= 4 {
				stdAns := std.AnswerLatex
				if sk.partNorm != "" {
					stdAns = ""
					for _, sp := range std.Parts {
						if partSubKey(sp.PartNo) == sk.partNorm {
							stdAns = sp.AnswerLatex
							break
						}
					}
				}
				stdKey := CanonConsensusKey(stdAns)
				if stdKey != "" {
					stdMatches := countDistinctSubs(byAns[stdKey])
					if float64(stdMatches)/float64(totalSubs) < 0.10 {
						for ck, grp := range byAns {
							grpSubs := countDistinctSubs(grp)
							if ck == stdKey || grpSubs < 4 || float64(grpSubs)/float64(totalSubs) < 0.40 {
								continue
							}
							grpSummary := buildConsensusGroupSummary(batchID, sk.slotID, sk.qNorm, sk.partNorm, grp[0].PartNo, ck, grp, grpSubs)
							prefix := ""
							if grp[0].PartNo != "" {
								prefix = "小问 " + grp[0].PartNo + "："
							}
							dispAns := TruncateRunes(firstNonEmpty(grp[0].RawAns, ck), 40)
							prompt := fmt.Sprintf("%s全班 %d/%d 人均得出「%s」，与当前 AI 参考答案「%s」不同，请核实参考答案与判分",
								prefix, grpSubs, totalSubs, dispAns, TruncateRunes(stdAns, 40))
							for _, ob := range grp {
								if ob.Verdict == "wrong" || ob.Verdict == "partial" {
									addRecall(ob, prompt, grpSummary)
								}
							}
						}
					}
				}
			}
		}

		if len(plans) == 0 {
			return nil
		}

		subIDSet := make(map[string]bool)
		for _, pl := range plans {
			subIDSet[pl.Row.SubID] = true
		}
		subIDs := make([]string, 0, len(subIDSet))
		for sid := range subIDSet {
			subIDs = append(subIDs, sid)
		}
		sort.Strings(subIDs)

		lockedSubs := make(map[string]sqlcgen.Submission, len(subIDs))
		for _, sid := range subIDs {
			ls, lerr := q.LockSubmissionByID(ctx, sid)
			if lerr != nil {
				if db.IsNotFound(lerr) {
					continue
				}
				return lerr
			}
			lockedSubs[sid] = ls
		}
		for _, sid := range subIDs {
			if _, ok := lockedSubs[sid]; !ok {
				continue
			}
			if _, lerr := q.LockQuestionResultsBySubmissionID(ctx, sid); lerr != nil {
				return lerr
			}
		}

		resultIDs := make([]string, 0, len(plans))
		for rid := range plans {
			resultIDs = append(resultIDs, rid)
		}
		sort.Strings(resultIDs)

		stamp := NextMonotonicTime()
		touchedSubs := make(map[string]bool)
		var recalledResultIDs []string
		for _, rid := range resultIDs {
			pl := plans[rid]
			sn := pl.Row
			if _, ok := lockedSubs[sn.SubID]; !ok {
				continue
			}
			var ev ReviewEvidence
			if len(sn.ReviewEvidenceRaw) > 2 && string(sn.ReviewEvidenceRaw) != "null" {
				_ = json.Unmarshal(sn.ReviewEvidenceRaw, &ev)
			}
			if ev.Primary == "" {
				ev.Primary = strings.TrimSpace(sn.StudentAnswer)
			}
			enrichConsensusReviewEvidence(&ev, resolveStd(sn.PaperSlotID, NormalizeQuestionNo(sn.QuestionNo)), sn)
			joinedPrompt := TruncateRunes(strings.Join(pl.Prompts, "；"), 500)
			if ev.QuestionToTeacher == "" {
				ev.QuestionToTeacher = joinedPrompt
			} else if !strings.Contains(ev.QuestionToTeacher, joinedPrompt) {
				ev.QuestionToTeacher = TruncateRunes(ev.QuestionToTeacher+"；"+joinedPrompt, 500)
			}
			if len(pl.FocusPartNos) > 0 {
				ev.FocusPartNos = uniqueStrings(append(ev.FocusPartNos, pl.FocusPartNos...))
			}
			if ev.DecisionSource == "" {
				ev.DecisionSource = "cohort_consensus"
			}
			applyConsensusGroupsToEvidence(&ev, pl.ConsensusGroups)
			tag, uerr := tx.Exec(ctx, `
				UPDATE question_results
				SET status = 'needs_review', review_evidence = $2, updated_at = $3
				WHERE id = $1 AND status = 'ok' AND teacher_overridden = false`,
				rid, ev, stamp,
			)
			if uerr != nil {
				return uerr
			}
			if tag.RowsAffected() == 0 {
				continue
			}
			touchedSubs[sn.SubID] = true
			recalledResultIDs = append(recalledResultIDs, rid)
			recalledEvents = append(recalledEvents, BatchEventPayload{
				Type: "result", BatchID: batchID, SubmissionID: sn.SubID, ResultID: rid, Status: "needs_review",
			})
			if sn.AnswerSliceKey == nil || *sn.AnswerSliceKey == "" {
				var regs []AnswerRegion
				if len(sn.AnswerRegionsRaw) > 2 {
					_ = json.Unmarshal(sn.AnswerRegionsRaw, &regs)
				}
				if len(regs) > 0 || sn.AnchorY != nil {
					slicesToCrop = append(slicesToCrop, pendingConsensusSlice{
						SubID: sn.SubID, PageCount: sn.PageCount, RenderedPageSetID: sn.RenderedPageSetID,
						ResultID: rid, QuestionNo: sn.QuestionNo, Page: int(max(1, sn.Page)),
						AnchorY: sn.AnchorY, Regions: regs,
					})
				}
			}
		}

		for _, sid := range subIDs {
			if !touchedSubs[sid] {
				continue
			}
			sub := lockedSubs[sid]
			subSaved, oldExp, oldExpDet, rerr := RecomputeSubmissionTx(ctx, q, sub, sub.Status, sub.ProgressText, sub.Error, sub.AnswerSheetWarning)
			if rerr != nil {
				return rerr
			}
			if oldExp != nil && *oldExp != "" {
				oldExportKeys = append(oldExportKeys, *oldExp)
			}
			if oldExpDet != nil && *oldExpDet != "" {
				oldExportKeys = append(oldExportKeys, *oldExpDet)
			}
			recalledEvents = append(recalledEvents, BatchEventPayload{
				Type: "submission", BatchID: batchID, SubmissionID: sid,
				Status: subSaved.Status, ProgressText: subSaved.ProgressText, PageCount: subSaved.PageCount,
			})
		}
		var werr error
		retiredFigs, retiredCorrs, werr = withdrawRecalledMistakesTx(ctx, q, b.OwnerID, lockedSubs, recalledResultIDs)
		return werr
	})
	if err != nil {
		return err
	}
	finalizeConsensusReconcile(ctx, deps, oldExportKeys, retiredFigs, retiredCorrs, slicesToCrop, recalledEvents)
	return nil
}
