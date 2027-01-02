package grader

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// ErrDraftNeedsConfirmation indicates that a batch's auto-anchored DraftStandard
// has detected anchor blockers and is suspended awaiting teacher confirmation.
var ErrDraftNeedsConfirmation = errors.New("批次共享标准定锚存在待确认风险项，请人工确认草稿标准后继续批改")

func buildDraftSlotID(idx int, rawNo string) string {
	normNo := NormalizeQuestionNo(rawNo)
	if normNo == "" {
		normNo = fmt.Sprintf("q%d", idx+1)
	}
	return TruncateRunes(fmt.Sprintf("slot_%d_%s", idx+1, normNo), 128)
}

func isDraftQuestionTeacherConfirmed(dq DraftStandardQuestion) bool {
	if !(dq.TeacherConfirmed || strings.EqualFold(strings.TrimSpace(dq.AnswerSource), "teacher")) {
		return false
	}
	if domainpolicy.HasUnresolvedWarning(dq.AnalysisLatex, nil) {
		return false
	}
	return strings.TrimSpace(dq.AnswerLatex) != "" ||
		strings.TrimSpace(dq.AnalysisLatex) != "" ||
		len(dq.Rubric) > 0
}

func hasDraftQuestionTrustMetadata(ds *DraftStandard) bool {
	if ds == nil {
		return false
	}
	for _, dq := range ds.Questions {
		if dq.TeacherConfirmed || strings.TrimSpace(dq.AnswerSource) != "" {
			return true
		}
	}
	return false
}

// collectDraftAnchorBlockers inspects solved DraftStandard questions for conflict tags,
// unverified planar-geometry tags, or missing reference answers/rubrics.
func collectDraftAnchorBlockers(qs []DraftStandardQuestion) []string {
	var blockers []string
	seen := make(map[string]bool)
	add := func(msg string) {
		if msg == "" || seen[msg] {
			return
		}
		seen[msg] = true
		blockers = append(blockers, msg)
	}
	for _, dq := range qs {
		if analysisHasConflictTag(dq.AnalysisLatex, nil) {
			add(fmt.Sprintf("第 %s 题存在多窗口定锚答案冲突待核", dq.No))
		}
		if analysisHasUnverifiedGeoTag(dq.AnalysisLatex, nil) {
			add(fmt.Sprintf("第 %s 题平面几何定锚未经数值沙箱验证", dq.No))
		}
		if strings.TrimSpace(dq.AnswerLatex) == "" && len(dq.Rubric) == 0 {
			add(fmt.Sprintf("第 %s 题缺少参考答案", dq.No))
		}
	}
	return blockers
}

// assignDraftSlotIDs preserves existing paper_items.id (or prior draft SlotID) for each
// solved question and assigns deterministic slot_<idx>_<normNo> for new slots.
func assignDraftSlotIDs(
	ctx context.Context,
	q *sqlcgen.Queries,
	paperID *string,
	prevDS *DraftStandard,
	qs []DraftStandardQuestion,
) []DraftStandardQuestion {
	out := make([]DraftStandardQuestion, len(qs))
	copy(out, qs)

	existingItemByNorm := make(map[string]string)
	existingItemIDs := make(map[string]bool)
	if q != nil && paperID != nil && *paperID != "" {
		if pqs, err := q.ListPaperQuestionsByPaperID(ctx, *paperID); err == nil {
			seenNorm := make(map[string]int, len(pqs))
			for _, pq := range pqs {
				existingItemIDs[pq.ID] = true
				nk := NormalizeQuestionNo(pq.No)
				seenNorm[nk]++
				key := nk
				if seenNorm[nk] >= 2 {
					key = NormalizeQuestionNo(fmt.Sprintf("M%d-%s", seenNorm[nk], nk))
				}
				if key != "" {
					existingItemByNorm[key] = pq.ID
				}
			}
		}
	}
	prevSlotByNorm := make(map[string]string)
	if prevDS != nil {
		for _, pq := range prevDS.Questions {
			if sid := strings.TrimSpace(pq.SlotID); sid != "" {
				if nk := NormalizeQuestionNo(pq.No); nk != "" {
					prevSlotByNorm[nk] = sid
				}
			}
		}
	}
	usedSlots := make(map[string]bool, len(out))
	for i := range out {
		nk := NormalizeQuestionNo(out[i].No)
		cur := strings.TrimSpace(out[i].SlotID)
		if cur != "" && existingItemIDs[cur] && !usedSlots[cur] {
			out[i].SlotID = cur
			usedSlots[cur] = true
			continue
		}
		if piID := existingItemByNorm[nk]; piID != "" && !usedSlots[piID] {
			out[i].SlotID = piID
			usedSlots[piID] = true
			continue
		}
		if prevID := prevSlotByNorm[nk]; prevID != "" && !usedSlots[prevID] {
			out[i].SlotID = prevID
			usedSlots[prevID] = true
			continue
		}
		if cur != "" && !usedSlots[cur] {
			out[i].SlotID = cur
			usedSlots[cur] = true
			continue
		}
		gen := buildDraftSlotID(i, out[i].No)
		for usedSlots[gen] {
			gen = TruncateRunes(fmt.Sprintf("%s_%d", gen, i+1), 128)
		}
		out[i].SlotID = gen
		usedSlots[gen] = true
	}
	return out
}

// isBatchInTerminalReleaseStateTx reports whether the batch has already been published
// offline (no linked assignment and published=true) or has any online assignment
// submission returned to a student.
func isBatchInTerminalReleaseStateTx(ctx context.Context, tx pgx.Tx, live sqlcgen.Batch) (bool, error) {
	var hasAssignment bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM assignments WHERE batch_id = $1)`, live.ID).Scan(&hasAssignment); err != nil {
		return false, err
	}
	if !hasAssignment {
		return live.Published, nil
	}
	var hasReturned bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM assignments a
			JOIN assignment_submissions asub ON asub.assignment_id = a.id
			WHERE a.batch_id = $1 AND asub.state = 'returned'
		)`, live.ID).Scan(&hasReturned); err != nil {
		return false, err
	}
	return hasReturned, nil
}
