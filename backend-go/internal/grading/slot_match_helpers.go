package grading

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

var reModulePrefixedNo = regexp.MustCompile(`(?i)^M([1-9][0-9]*)-(.+)$`)

func parseModulePrefixedNo(raw string) (modIdx int, baseNo string, ok bool) {
	m := reModulePrefixedNo.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 3 {
		return 0, "", false
	}
	idx, err := strconv.Atoi(m[1])
	if err != nil || idx < 1 {
		return 0, "", false
	}
	base := strings.TrimSpace(m[2])
	if normalizeQuestionNo(base) == "" {
		return 0, "", false
	}
	return idx, base, true
}

func slotNoMatches(questionNo, slotNo string) bool {
	slotNorm := normalizeQuestionNo(slotNo)
	if normalizeQuestionNo(questionNo) == slotNorm {
		return true
	}
	_, baseNo, ok := parseModulePrefixedNo(questionNo)
	return ok && normalizeQuestionNo(baseNo) == slotNorm
}

type paperSlotEntry struct {
	no   string
	pq   *sourceQuestionInfo
	item *sqlcgen.PaperItem
}

type linkSlotMatch struct {
	pq        *sourceQuestionInfo
	item      *sqlcgen.PaperItem
	alignedNo *string
}

func assignLinkPaperSlots(
	subRows []sqlcgen.QuestionResult,
	pqs []sqlcgen.ListPaperQuestionsByPaperIDRow,
	items []sqlcgen.PaperItem,
) map[string]linkSlotMatch {
	itemByID := make(map[string]sqlcgen.PaperItem, len(items))
	itemsByNo := make(map[string][]sqlcgen.PaperItem, len(items))
	for i := range items {
		it := items[i]
		itemByID[it.ID] = it
		nk := normalizeQuestionNo(it.No)
		itemsByNo[nk] = append(itemsByNo[nk], it)
	}
	pqsByNo := make(map[string][]paperSlotEntry, len(pqs))
	for _, pq := range pqs {
		entry := paperSlotEntry{no: pq.No, pq: fromListPaperQuestionRow(pq)}
		if it, ok := itemByID[pq.ID]; ok {
			itCopy := it
			entry.item = &itCopy
		}
		nk := normalizeQuestionNo(pq.No)
		pqsByNo[nk] = append(pqsByNo[nk], entry)
	}

	ordered := append([]sqlcgen.QuestionResult(nil), subRows...)
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].OrderIndex != ordered[j].OrderIndex {
			return ordered[i].OrderIndex < ordered[j].OrderIndex
		}
		if ordered[i].Page != ordered[j].Page {
			return ordered[i].Page < ordered[j].Page
		}
		return ordered[i].ID < ordered[j].ID
	})

	matches := make(map[string]linkSlotMatch, len(ordered))
	usedPQ := make(map[string]bool, len(pqs))
	usedItem := make(map[string]bool, len(items))

	markEntry := func(rowID string, entry paperSlotEntry, align bool) {
		m := linkSlotMatch{pq: entry.pq, item: entry.item}
		if align && strings.TrimSpace(entry.no) != "" {
			noCopy := entry.no
			m.alignedNo = &noCopy
		}
		matches[rowID] = m
		usedPQ[entry.pq.ID] = true
		if entry.item != nil {
			usedItem[entry.item.ID] = true
		}
	}

	// Pass 1: honor explicit M<k>-<baseNo> results before sequential consumption.
	for _, row := range ordered {
		modIdx, baseNo, ok := parseModulePrefixedNo(row.QuestionNo)
		if !ok {
			continue
		}
		exactNorm := normalizeQuestionNo(row.QuestionNo)
		assigned := false
		for _, entry := range pqsByNo[exactNorm] {
			if !usedPQ[entry.pq.ID] {
				markEntry(row.ID, entry, false)
				assigned = true
				break
			}
		}
		if assigned {
			continue
		}
		baseNorm := normalizeQuestionNo(baseNo)
		if slots := pqsByNo[baseNorm]; modIdx-1 < len(slots) && !usedPQ[slots[modIdx-1].pq.ID] {
			markEntry(row.ID, slots[modIdx-1], true)
			continue
		}
		if len(pqsByNo[exactNorm]) == 0 {
			for i := range itemsByNo[exactNorm] {
				it := itemsByNo[exactNorm][i]
				if !usedItem[it.ID] {
					matches[row.ID] = linkSlotMatch{item: &it}
					usedItem[it.ID] = true
					assigned = true
					break
				}
			}
			if assigned {
				continue
			}
		}
		if len(pqsByNo[baseNorm]) == 0 {
			if its := itemsByNo[baseNorm]; modIdx-1 < len(its) && !usedItem[its[modIdx-1].ID] {
				it := its[modIdx-1]
				noCopy := it.No
				matches[row.ID] = linkSlotMatch{item: &it, alignedNo: &noCopy}
				usedItem[it.ID] = true
			}
		}
	}

	// Pass 2: consume remaining slots 1-to-1 in submission reading order.
	for _, row := range ordered {
		if _, done := matches[row.ID]; done {
			continue
		}
		normNo := normalizeQuestionNo(row.QuestionNo)
		assigned := false
		for _, entry := range pqsByNo[normNo] {
			if !usedPQ[entry.pq.ID] {
				markEntry(row.ID, entry, false)
				assigned = true
				break
			}
		}
		if assigned || len(pqsByNo[normNo]) > 0 {
			continue
		}
		for i := range itemsByNo[normNo] {
			it := itemsByNo[normNo][i]
			if !usedItem[it.ID] {
				matches[row.ID] = linkSlotMatch{item: &it}
				usedItem[it.ID] = true
				break
			}
		}
	}
	return matches
}

func buildSlotLookup(pqs []sqlcgen.ListPaperQuestionsByPaperIDRow) (map[string]*sourceQuestionInfo, map[string][]*sourceQuestionInfo) {
	byID := make(map[string]*sourceQuestionInfo, len(pqs))
	byNo := make(map[string][]*sourceQuestionInfo, len(pqs))
	for _, pq := range pqs {
		info := fromListPaperQuestionRow(pq)
		byID[pq.ID] = info
		nk := normalizeQuestionNo(pq.No)
		byNo[nk] = append(byNo[nk], info)
	}
	return byID, byNo
}

func buildOtherSlotUsage(
	all []sqlcgen.QuestionResult,
	excludeIDs map[string]bool,
	pqByID map[string]*sourceQuestionInfo,
	pqNoByID map[string]string,
) (usedSlots map[string]bool, countByNo map[string]int) {
	usedSlots = make(map[string]bool, len(all))
	countByNo = make(map[string]int, len(all))
	for _, row := range all {
		if excludeIDs[row.ID] {
			continue
		}
		slotID := derefStr(row.PaperItemID)
		if slotID == "" {
			slotID = derefStr(row.PaperQuestionID)
		}
		if slotID != "" {
			usedSlots[slotID] = true
			if _, ok := pqByID[slotID]; ok {
				countByNo[normalizeQuestionNo(pqNoByID[slotID])]++
				continue
			}
		}
		countByNo[normalizeQuestionNo(row.QuestionNo)]++
	}
	return usedSlots, countByNo
}

func resolveSplitPartSlots(
	live sqlcgen.QuestionResult,
	all []sqlcgen.QuestionResult,
	parts []splitResultPartReq,
	pqs []sqlcgen.ListPaperQuestionsByPaperIDRow,
) ([]*sourceQuestionInfo, error) {
	pqByID, pqsByNo := buildSlotLookup(pqs)
	pqNoByID := make(map[string]string, len(pqs))
	for _, pq := range pqs {
		pqNoByID[pq.ID] = pq.No
	}
	usedSlots, countByNo := buildOtherSlotUsage(all, map[string]bool{live.ID: true}, pqByID, pqNoByID)
	liveSlotID := derefStr(live.PaperItemID)
	if liveSlotID == "" {
		liveSlotID = derefStr(live.PaperQuestionID)
	}
	assigned := make([]*sourceQuestionInfo, len(parts))

	// Pass 1: validate and reserve explicit paperQuestionId assignments first.
	for i, p := range parts {
		slotID := strings.TrimSpace(derefStr(p.PaperQuestionID))
		if slotID == "" {
			continue
		}
		pq, ok := pqByID[slotID]
		if !ok {
			return nil, errBadRequest("指定的试卷题目槽位不存在或不属于当前批次试卷")
		}
		slotNo := pqNoByID[slotID]
		if !slotNoMatches(p.QuestionNo, slotNo) {
			return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」与所选模块槽位不匹配", p.QuestionNo))
		}
		if usedSlots[slotID] {
			return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」对应模块槽位重复", p.QuestionNo))
		}
		usedSlots[slotID] = true
		countByNo[normalizeQuestionNo(slotNo)]++
		assigned[i] = pq
	}

	// Pass 2: assign implicit parts against available module slots or reject collisions.
	for i, p := range parts {
		if assigned[i] != nil || strings.TrimSpace(derefStr(p.PaperQuestionID)) != "" {
			continue
		}
		nk := normalizeQuestionNo(p.QuestionNo)
		slots := pqsByNo[nk]
		if len(slots) == 0 {
			if modIdx, baseNo, ok := parseModulePrefixedNo(p.QuestionNo); ok {
				baseNorm := normalizeQuestionNo(baseNo)
				baseSlots := pqsByNo[baseNorm]
				if modIdx-1 < len(baseSlots) {
					cand := baseSlots[modIdx-1]
					if usedSlots[cand.ID] || countByNo[baseNorm] >= len(baseSlots) {
						return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」与现有题号重复", p.QuestionNo))
					}
					usedSlots[cand.ID] = true
					countByNo[baseNorm]++
					assigned[i] = cand
					continue
				}
			}
		}
		if len(slots) > 1 {
			if countByNo[nk] >= len(slots) {
				return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」超出试卷该题号槽位数或与现有题号重复", p.QuestionNo))
			}
			var chosen *sourceQuestionInfo
			if liveSlotID != "" && !usedSlots[liveSlotID] {
				for _, sl := range slots {
					if sl.ID == liveSlotID {
						chosen = sl
						break
					}
				}
			}
			if chosen == nil {
				for _, sl := range slots {
					if !usedSlots[sl.ID] {
						chosen = sl
						break
					}
				}
			}
			if chosen == nil {
				return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」与现有题号重复", p.QuestionNo))
			}
			usedSlots[chosen.ID] = true
			countByNo[nk]++
			assigned[i] = chosen
			continue
		}
		if countByNo[nk] > 0 {
			return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」与现有题号重复", p.QuestionNo))
		}
		if len(slots) == 1 {
			if usedSlots[slots[0].ID] {
				return nil, errBadRequest(fmt.Sprintf("拆出题号「%s」对应模块槽位重复", p.QuestionNo))
			}
			usedSlots[slots[0].ID] = true
			assigned[i] = slots[0]
		}
		countByNo[nk]++
	}
	return assigned, nil
}

func resolveMergeTargetSlot(
	picked []sqlcgen.QuestionResult,
	all []sqlcgen.QuestionResult,
	excludeIDs map[string]bool,
	targetNo string,
	reqSlotID *string,
	pqs []sqlcgen.ListPaperQuestionsByPaperIDRow,
) (*sourceQuestionInfo, error) {
	pqByID, pqsByNo := buildSlotLookup(pqs)
	pqNoByID := make(map[string]string, len(pqs))
	for _, pq := range pqs {
		pqNoByID[pq.ID] = pq.No
	}
	usedSlots, countByNo := buildOtherSlotUsage(all, excludeIDs, pqByID, pqNoByID)
	normNo := normalizeQuestionNo(targetNo)

	if slotID := strings.TrimSpace(derefStr(reqSlotID)); slotID != "" {
		pq, ok := pqByID[slotID]
		if !ok {
			return nil, errBadRequest("指定的试卷题目槽位不存在或不属于当前批次试卷")
		}
		if !slotNoMatches(targetNo, pqNoByID[slotID]) {
			return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与所选模块槽位不匹配", targetNo))
		}
		if usedSlots[slotID] {
			return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」对应模块槽位与现有题目冲突", targetNo))
		}
		return pq, nil
	}

	slots := pqsByNo[normNo]
	if len(slots) == 0 {
		if modIdx, baseNo, ok := parseModulePrefixedNo(targetNo); ok {
			baseNorm := normalizeQuestionNo(baseNo)
			baseSlots := pqsByNo[baseNorm]
			if modIdx-1 < len(baseSlots) {
				cand := baseSlots[modIdx-1]
				if usedSlots[cand.ID] || countByNo[baseNorm] >= len(baseSlots) {
					return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与现有题目冲突", targetNo))
				}
				return cand, nil
			}
		}
	}
	if len(slots) > 1 {
		if countByNo[normNo] >= len(slots) {
			return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与现有题目冲突", targetNo))
		}
		for _, p := range picked {
			sid := derefStr(p.PaperItemID)
			if sid == "" {
				sid = derefStr(p.PaperQuestionID)
			}
			if sid == "" || usedSlots[sid] {
				continue
			}
			for _, sl := range slots {
				if sl.ID == sid {
					return sl, nil
				}
			}
		}
		for _, sl := range slots {
			if !usedSlots[sl.ID] {
				return sl, nil
			}
		}
		return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与现有题目冲突", targetNo))
	}
	if countByNo[normNo] > 0 {
		return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与现有题目冲突", targetNo))
	}
	if len(slots) == 1 {
		if usedSlots[slots[0].ID] {
			return nil, errBadRequest(fmt.Sprintf("合并后的题号「%s」与现有题目冲突", targetNo))
		}
		return slots[0], nil
	}
	return nil, nil
}

func listAnomalySubIDs(ctx context.Context, db sqlcgen.DBTX, subIDs []string) (map[string]bool, error) {
	out := make(map[string]bool)
	if len(subIDs) == 0 || db == nil {
		return out, nil
	}
	rows, err := db.Query(ctx, `
		SELECT id FROM submissions
		WHERE id = ANY($1::text[])
		  AND jsonb_typeof(grading_anomalies) = 'array'
		  AND jsonb_array_length(grading_anomalies) > 0`, subIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

func settledResultWithHold(qr sqlcgen.QuestionResult, heldIDs map[string]bool) bool {
	if heldIDs[qr.ID] {
		return false
	}
	return settledResult(qr)
}
