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

type consensusRowSnap struct {
	SubID             string
	PageCount         int32
	RenderedPageSetID *string
	ResultID          string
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

// ReconcileBatchConsensus enforces cross-submission grading consistency across settled submissions
// of a batch: identical canonical answers with conflicting verdicts/scores (or cohort-majority answers
// contradicting an unverified AI draft standard) are recalled to needs_review for teacher arbitration.
func ReconcileBatchConsensus(ctx context.Context, deps *WorkerDeps, batchID string) error {
	if deps == nil || deps.Pool == nil || strings.TrimSpace(batchID) == "" {
		return nil
	}
	var recalledEvents []BatchEventPayload
	var slicesToCrop []pendingConsensusSlice

	err := runTxWithLockRetry(ctx, deps.Pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		recalledEvents = nil
		slicesToCrop = nil

		b, err := q.LockBatchByID(ctx, batchID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		liveFormal := hasFormalPaperRead(ctx, q, b.PaperID)
		standards, err := loadBatchStandards(ctx, q, b, liveFormal)
		if err != nil {
			return err
		}
		stdByNorm := make(map[string]*StandardItem, len(standards))
		for i := range standards {
			stdByNorm[NormalizeQuestionNo(standards[i].No)] = &standards[i]
		}

		rows, err := tx.Query(ctx, `
			SELECT s.id, s.page_count, s.rendered_page_set_id,
			       r.id, r.question_no, r.page, r.anchor_y, r.verdict, r.score, r.max_score,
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
		for rows.Next() {
			var sn consensusRowSnap
			if err := rows.Scan(
				&sn.SubID, &sn.PageCount, &sn.RenderedPageSetID,
				&sn.ResultID, &sn.QuestionNo, &sn.Page, &sn.AnchorY, &sn.Verdict, &sn.Score, &sn.MaxScore,
				&sn.Status, &sn.StudentAnswer, &sn.SelectedOption, &sn.AnswerRegionsRaw,
				&sn.AnswerSliceKey, &sn.PartResultsRaw, &sn.TeacherOverridden, &sn.ReviewEvidenceRaw,
			); err != nil {
				rows.Close()
				return err
			}
			snaps = append(snaps, sn)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		if len(snaps) < 2 {
			return nil
		}

		type slotKey struct {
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
					sk := slotKey{qNorm: qNorm, partNorm: NormalizeQuestionNo(pr.PartNo)}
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
			sk := slotKey{qNorm: qNorm}
			obsBySlot[sk] = append(obsBySlot[sk], consensusObs{
				Row: sn, RawAns: rawAns, CanonKey: ck,
				Verdict: sn.Verdict, Score: sn.Score, MaxScore: sn.MaxScore,
			})
		}

		plans := make(map[string]*consensusRecallPlan)
		addRecall := func(obs consensusObs, prompt string) {
			if obs.Row.TeacherOverridden || obs.Row.Status != "ok" {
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
		}

		for sk, list := range obsBySlot {
			std := stdByNorm[sk.qNorm]
			atomicObj := sk.partNorm == "" && isAtomicBinaryObjective(std)
			byAns := make(map[string][]consensusObs)
			for _, ob := range list {
				byAns[ob.CanonKey] = append(byAns[ob.CanonKey], ob)
			}

			// Rule C1: Identical canonical answer receiving conflicting verdicts or atomic scores across classmates.
			for _, grp := range byAns {
				if len(grp) < 2 {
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
					if ob.Row.TeacherOverridden {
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
				dispAns := TruncateRunes(firstNonEmpty(grp[0].RawAns, grp[0].CanonKey), 40)
				prefix := ""
				if grp[0].PartNo != "" {
					prefix = "小问 " + grp[0].PartNo + "："
				}
				prompt := fmt.Sprintf("%s同班 %d 人作答「%s」，判分不一致（正确 %d、半对 %d、错误 %d），请统一裁定",
					prefix, len(grp), dispAns, verdictCnt["correct"], verdictCnt["partial"], verdictCnt["wrong"])

				if goldVerdict != "" && !goldConflict {
					for _, ob := range grp {
						scoreMismatch := goldScoreCents != nil && ob.Score != nil && ToScoreCents(*ob.Score) != *goldScoreCents
						if ob.Verdict != goldVerdict || scoreMismatch {
							addRecall(ob, prompt)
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
						addRecall(ob, prompt)
					}
				}
			}

			// Rule C2: Cohort majority (>=4 students & >=40%) contradicts unverified AI DraftStandard (<10% match).
			if !liveFormal && std != nil && len(list) >= 4 {
				stdAns := std.AnswerLatex
				if sk.partNorm != "" {
					stdAns = ""
					for _, sp := range std.Parts {
						if NormalizeQuestionNo(sp.PartNo) == sk.partNorm {
							stdAns = sp.AnswerLatex
							break
						}
					}
				}
				stdKey := CanonConsensusKey(stdAns)
				if stdKey != "" {
					stdMatches := len(byAns[stdKey])
					if float64(stdMatches)/float64(len(list)) < 0.10 {
						for ck, grp := range byAns {
							if ck == stdKey || len(grp) < 4 || float64(len(grp))/float64(len(list)) < 0.40 {
								continue
							}
							prefix := ""
							if grp[0].PartNo != "" {
								prefix = "小问 " + grp[0].PartNo + "："
							}
							dispAns := TruncateRunes(firstNonEmpty(grp[0].RawAns, ck), 40)
							prompt := fmt.Sprintf("%s全班 %d/%d 人均得出「%s」，与当前 AI 参考答案「%s」不同，请核实参考答案与判分",
								prefix, len(grp), len(list), dispAns, TruncateRunes(stdAns, 40))
							for _, ob := range grp {
								if ob.Verdict == "wrong" || ob.Verdict == "partial" {
									addRecall(ob, prompt)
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
			if std := stdByNorm[NormalizeQuestionNo(sn.QuestionNo)]; std != nil {
				if len(ev.Rubric) == 0 {
					ev.Rubric = std.Rubric
				}
				if len(ev.Parts) == 0 {
					ev.Parts = std.Parts
				}
			}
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
			subSaved, _, _, rerr := RecomputeSubmissionTx(ctx, q, sub, sub.Status, sub.ProgressText, sub.Error, sub.AnswerSheetWarning)
			if rerr != nil {
				return rerr
			}
			recalledEvents = append(recalledEvents, BatchEventPayload{
				Type: "submission", BatchID: batchID, SubmissionID: sid,
				Status: subSaved.Status, ProgressText: subSaved.ProgressText, PageCount: subSaved.PageCount,
			})
		}
		return nil
	})
	if err != nil {
		return err
	}

	if deps.PyTools != nil && deps.Store != nil {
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
	for _, ev := range recalledEvents {
		_ = PublishBatchEvent(ctx, deps.Pool, ev)
	}
	return nil
}
