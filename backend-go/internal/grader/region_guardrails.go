package grader

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

func addAuditFinding(m map[string][]RegionAuditFinding, key string, f RegionAuditFinding) {
	for _, ex := range m[key] {
		if ex.Code == f.Code && ex.Message == f.Message {
			return
		}
	}
	m[key] = append(m[key], f)
}

func effectiveSlotKey(r RegionAuditRow) string {
	if k := strings.TrimSpace(r.SlotKey); k != "" {
		return k
	}
	return NormalizeQuestionNo(r.QuestionNo)
}

func buildRegionAuditRows(rows []GradedQuestion) []RegionAuditRow {
	normCnt := make(map[string]int, len(rows))
	for _, row := range rows {
		normCnt[NormalizeQuestionNo(row.QuestionNo)]++
	}
	out := make([]RegionAuditRow, len(rows))
	for i, row := range rows {
		nk := NormalizeQuestionNo(row.QuestionNo)
		sk := nk
		if row.PaperItemID != "" {
			sk = "slot:" + row.PaperItemID
		} else if normCnt[nk] > 1 {
			sk = fmt.Sprintf("idx:%d:%s", i, nk)
		}
		out[i] = RegionAuditRow{
			SlotKey:       sk,
			QuestionNo:    row.QuestionNo,
			Page:          row.Page,
			Pages:         row.Pages,
			AnchorY:       row.AnchorY,
			AnswerRegions: row.AnswerRegions,
		}
	}
	return out
}

// AuditSubmissionAnswerRegions mirrors auditSubmissionAnswerRegions in regionGuardrails.ts.
func AuditSubmissionAnswerRegions(rows []GradedQuestion) map[string][]RegionAuditFinding {
	return AuditSubmissionAnswerRegionRows(buildRegionAuditRows(rows))
}

// AuditSubmissionAnswerRegionRows audits spatial regions keyed by each row's unique SlotKey
// while keeping human-readable QuestionNo for warning text and sequence checks.
func AuditSubmissionAnswerRegionRows(rows []RegionAuditRow) map[string][]RegionAuditFinding {
	findings := make(map[string][]RegionAuditFinding)
	if len(rows) == 0 {
		return findings
	}
	type indexedRow struct {
		row         RegionAuditRow
		key         string
		normQNo     string
		parentKey   string
		subLabel    string
		moduleScope string
		seq         *parsedSectionSeq
		workRegions []AnswerRegion
	}
	sameParentScope := func(a, b indexedRow) bool {
		if a.parentKey == "" || a.parentKey != b.parentKey || a.moduleScope != b.moduleScope {
			return false
		}
		if a.normQNo == b.normQNo {
			return false
		}
		return a.subLabel != "" || b.subLabel != ""
	}
	seenNormSlot := make(map[string]string, len(rows))
	hasDupNormNo := false
	for _, r := range rows {
		nk := NormalizeQuestionNo(r.QuestionNo)
		ek := effectiveSlotKey(r)
		if prev, ok := seenNormSlot[nk]; ok && prev != ek {
			hasDupNormNo = true
			break
		}
		seenNormSlot[nk] = ek
	}
	indexed := make([]indexedRow, len(rows))
	curMod, lastMainNum := 1, 0
	seenInMod := make(map[string]bool)
	for i, row := range rows {
		nk := NormalizeQuestionNo(row.QuestionNo)
		parsed := ParseHierarchicalQuestionNo(row.QuestionNo)
		seq := parseNumericSequenceInfo(row.QuestionNo)
		pKey := parsed.NormParentNo
		if seq != nil {
			pKey = seq.parentKey
		}
		modScope := ""
		if modNum, ok := extractModuleNumber(row.QuestionNo); ok {
			modScope = fmt.Sprintf("m%d", modNum)
		} else if hasDupNormNo {
			if seenInMod[nk] || (seq != nil && lastMainNum > 0 && seq.mainNum < lastMainNum) {
				curMod++
				seenInMod = make(map[string]bool)
			}
			seenInMod[nk] = true
			if seq != nil {
				lastMainNum = seq.mainNum
			}
			modScope = fmt.Sprintf("mod:%d", curMod)
		}
		var work []AnswerRegion
		for _, r := range row.AnswerRegions {
			if r.Kind != "annotated_figure" {
				work = append(work, r)
			}
		}
		indexed[i] = indexedRow{
			row: row, key: effectiveSlotKey(row), normQNo: nk, parentKey: pKey,
			subLabel: parsed.SubLabel, moduleScope: modScope, seq: seq, workRegions: work,
		}
	}
	type pageEntry struct {
		item        indexedRow
		boxes       [][4]float64
		clusters    []columnCluster
		allFallback bool
	}
	byPage := make(map[int][]pageEntry)
	for _, it := range indexed {
		pm := make(map[int][]AnswerRegion)
		for _, r := range it.workRegions {
			pm[r.Page] = append(pm[r.Page], r)
		}
		for pg, regs := range pm {
			boxes := make([][4]float64, len(regs))
			allFB := true
			for i, r := range regs {
				boxes[i] = r.BBox
				if r.Source != "anchor_fallback" {
					allFB = false
				}
			}
			byPage[pg] = append(byPage[pg], pageEntry{item: it, boxes: boxes, clusters: buildColumnClusters(regs), allFallback: allFB})
		}
	}

	for pageNum, entries := range byPage {
		for i := 0; i < len(entries); i++ {
			for j := i + 1; j < len(entries); j++ {
				a, b := entries[i], entries[j]
				if a.item.key == b.item.key || sameParentScope(a.item, b.item) {
					continue
				}
				overlapped := false
				for _, bA := range a.boxes {
					for _, bB := range b.boxes {
						iou, cont, _ := ComputeBboxOverlapMetrics(bA, bB)
						if iou > 0.5 || cont > 0.7 {
							overlapped = true
							break
						}
					}
					if overlapped {
						break
					}
				}
				if overlapped {
					addAuditFinding(findings, a.item.key, RegionAuditFinding{
						Code: AuditOverlapSamePage, Message: fmt.Sprintf("与第 %s 题在第 %d 页作答框高度重叠，切片可能包含邻题内容", b.item.row.QuestionNo, pageNum),
						RelatedQuestionNos: []string{b.item.row.QuestionNo},
					})
					addAuditFinding(findings, b.item.key, RegionAuditFinding{
						Code: AuditOverlapSamePage, Message: fmt.Sprintf("与第 %s 题在第 %d 页作答框高度重叠，切片可能包含邻题内容", a.item.row.QuestionNo, pageNum),
						RelatedQuestionNos: []string{a.item.row.QuestionNo},
					})
				}
			}
		}
		var ordered []pageEntry
		for _, e := range entries {
			if e.item.seq != nil {
				ordered = append(ordered, e)
			}
		}
		sort.Slice(ordered, func(i, j int) bool {
			return CompareQuestionNos(ordered[i].item.row.QuestionNo, ordered[j].item.row.QuestionNo) < 0
		})
		for i := 0; i < len(ordered); i++ {
			for j := i + 1; j < len(ordered); j++ {
				ea, la := ordered[i], ordered[j]
				if ea.item.moduleScope != la.item.moduleScope || ea.item.seq.section != la.item.seq.section || ea.item.parentKey == la.item.parentKey {
					continue
				}
				inv := false
				for _, cA := range ea.clusters {
					for _, cB := range la.clusters {
						if (cA.allFallback && bboxWidth(cB.bbox) < 550) || (cB.allFallback && bboxWidth(cA.bbox) < 550) {
							continue
						}
						if AreRegionsInSameColumn(cA.bbox, cB.bbox) && bboxCenterY(cA.bbox) > bboxCenterY(cB.bbox)+25 && cA.bbox[1] > cB.bbox[1]+20 {
							inv = true
							break
						}
					}
					if inv {
						break
					}
				}
				if inv {
					addAuditFinding(findings, ea.item.key, RegionAuditFinding{
						Code: AuditOrderInversionSameColumn, Message: fmt.Sprintf("第 %d 页同栏题位位于第 %s 题下方（纵向倒序），疑似串题或错框", pageNum, la.item.row.QuestionNo),
						RelatedQuestionNos: []string{la.item.row.QuestionNo},
					})
					addAuditFinding(findings, la.item.key, RegionAuditFinding{
						Code: AuditOrderInversionSameColumn, Message: fmt.Sprintf("第 %d 页同栏题位位于第 %s 题上方（纵向倒序），疑似串题或错框", pageNum, ea.item.row.QuestionNo),
						RelatedQuestionNos: []string{ea.item.row.QuestionNo},
					})
				}
			}
		}
		var fbs []pageEntry
		for _, e := range entries {
			if e.allFallback && len(e.clusters) > 0 {
				fbs = append(fbs, e)
			}
		}
		for i := 0; i < len(fbs); i++ {
			for j := i + 1; j < len(fbs); j++ {
				a, b := fbs[i], fbs[j]
				if a.item.key == b.item.key || sameParentScope(a.item, b.item) {
					continue
				}
				bA, bB := a.clusters[0].bbox, b.clusters[0].bbox
				if math.Max(bA[1], bB[1])-math.Min(bA[3], bB[3]) <= 8 {
					addAuditFinding(findings, a.item.key, RegionAuditFinding{
						Code: AuditFallbackCrowded, Message: fmt.Sprintf("第 %d 页多题由题位纵坐标估算切片且与第 %s 题紧邻，建议核对原卷或重框", pageNum, b.item.row.QuestionNo),
						RelatedQuestionNos: []string{b.item.row.QuestionNo},
					})
					addAuditFinding(findings, b.item.key, RegionAuditFinding{
						Code: AuditFallbackCrowded, Message: fmt.Sprintf("第 %d 页多题由题位纵坐标估算切片且与第 %s 题紧邻，建议核对原卷或重框", pageNum, a.item.row.QuestionNo),
						RelatedQuestionNos: []string{a.item.row.QuestionNo},
					})
				}
			}
		}
	}

	for _, it := range indexed {
		if len(it.workRegions) == 0 {
			continue
		}
		allTiny := true
		for _, r := range it.workRegions {
			if !isTinyFragmentBbox(r.BBox) {
				allTiny = false
				break
			}
		}
		if allTiny {
			addAuditFinding(findings, it.key, RegionAuditFinding{
				Code: AuditTinyFragment, Message: fmt.Sprintf("第 %d 页作答框区域过小，可能仅裁到残缺片段或漏掉题号与笔迹", it.workRegions[0].Page),
			})
		}
	}

	type singleEntry struct {
		item    indexedRow
		mainNum int
		page    int
	}
	bySection := make(map[string][]singleEntry)
	for _, it := range indexed {
		if it.seq == nil {
			continue
		}
		pSet := make(map[int]struct{})
		for _, p := range it.row.Pages {
			if p >= 1 {
				pSet[p] = struct{}{}
			}
		}
		for _, rg := range it.row.AnswerRegions {
			if rg.Page >= 1 {
				pSet[rg.Page] = struct{}{}
			}
		}
		if len(pSet) == 0 && it.row.AnchorY == nil && len(it.row.AnswerRegions) == 0 {
			continue
		}
		if len(pSet) == 0 && it.row.Page >= 1 {
			pSet[it.row.Page] = struct{}{}
		}
		if len(pSet) != 1 {
			continue
		}
		var onlyPage int
		for p := range pSet {
			onlyPage = p
		}
		bySection[it.moduleScope+"|"+it.seq.section] = append(bySection[it.moduleScope+"|"+it.seq.section], singleEntry{item: it, mainNum: it.seq.mainNum, page: onlyPage})
	}
	for _, list := range bySection {
		type seqNode struct {
			mainNum int
			page    int
			items   []indexedRow
		}
		byMain := make(map[int][]singleEntry)
		for _, e := range list {
			byMain[e.mainNum] = append(byMain[e.mainNum], e)
		}
		var nums []int
		for n := range byMain {
			nums = append(nums, n)
		}
		sort.Ints(nums)
		var nodes []seqNode
		for _, n := range nums {
			grp := byMain[n]
			p0, same := grp[0].page, true
			var its []indexedRow
			for _, g := range grp {
				if g.page != p0 {
					same = false
					break
				}
				its = append(its, g.item)
			}
			if same {
				nodes = append(nodes, seqNode{mainNum: n, page: p0, items: its})
			}
		}
		if len(nodes) < 3 {
			continue
		}
		for i := 1; i < len(nodes)-1; i++ {
			prev, curr, next := nodes[i-1], nodes[i], nodes[i+1]
			if curr.mainNum-prev.mainNum > 3 || next.mainNum-curr.mainNum > 3 {
				continue
			}
			if prev.page <= next.page && (curr.page < prev.page || curr.page > next.page) {
				pl, nl := prev.items[0].row.QuestionNo, next.items[0].row.QuestionNo
				for _, it := range curr.items {
					addAuditFinding(findings, it.key, RegionAuditFinding{
						Code: AuditCrossPageJump, Message: fmt.Sprintf("本题标注在第 %d 页，但相邻题（第 %s 题 P%d、第 %s 题 P%d）页序不一致，页码疑似错位", curr.page, pl, prev.page, nl, next.page),
						RelatedQuestionNos: []string{pl, nl},
					})
				}
			}
		}
		first, second, third := nodes[0], nodes[1], nodes[2]
		if second.mainNum-first.mainNum <= 2 && third.mainNum-second.mainNum <= 2 && second.page <= third.page && first.page > second.page+1 && first.page > third.page {
			sl := second.items[0].row.QuestionNo
			for _, it := range first.items {
				addAuditFinding(findings, it.key, RegionAuditFinding{
					Code: AuditCrossPageJump, Message: fmt.Sprintf("本题标注在第 %d 页，明显晚于紧邻后续题（第 %s 题 P%d），页码疑似错位", first.page, sl, second.page),
					RelatedQuestionNos: []string{sl},
				})
			}
		}
		last, prevLast, prevPrev := nodes[len(nodes)-1], nodes[len(nodes)-2], nodes[len(nodes)-3]
		if last.mainNum-prevLast.mainNum <= 2 && prevLast.mainNum-prevPrev.mainNum <= 2 && prevPrev.page <= prevLast.page && last.page < prevLast.page-1 && last.page < prevPrev.page {
			pl := prevLast.items[0].row.QuestionNo
			for _, it := range last.items {
				addAuditFinding(findings, it.key, RegionAuditFinding{
					Code: AuditCrossPageJump, Message: fmt.Sprintf("本题标注在第 %d 页，明显早于前序题（第 %s 题 P%d），页码疑似错位", last.page, pl, prevLast.page),
					RelatedQuestionNos: []string{pl},
				})
			}
		}
	}
	return findings
}

func FormatPositionWarning(list []RegionAuditFinding) string {
	seen := make(map[string]struct{}, len(list))
	var uniq []string
	for _, f := range list {
		msg := strings.TrimSpace(f.Message)
		if msg == "" {
			continue
		}
		if _, ok := seen[msg]; ok {
			continue
		}
		seen[msg] = struct{}{}
		uniq = append(uniq, msg)
		if len(uniq) == 2 {
			break
		}
	}
	joined := strings.Join(uniq, "；")
	rs := []rune(joined)
	if len(rs) > 380 {
		return string(rs[:377]) + "…"
	}
	return joined
}

func ApplyAnswerRegionGuardrails(rows []GradedQuestion) []GradedQuestion {
	auditRows := buildRegionAuditRows(rows)
	findingsMap := AuditSubmissionAnswerRegionRows(auditRows)
	out := append([]GradedQuestion(nil), rows...)
	if len(findingsMap) == 0 {
		return out
	}
	for i := range out {
		list := findingsMap[effectiveSlotKey(auditRows[i])]
		if len(list) == 0 {
			continue
		}
		warn := FormatPositionWarning(list)
		out[i].PositionWarning = warn
		if len(out[i].AnswerRegions) > 0 {
			regs := append([]AnswerRegion(nil), out[i].AnswerRegions...)
			for idx := range regs {
				if idx == 0 || regs[idx].Kind == "work" {
					regs[idx].Warning = warn
				}
			}
			out[i].AnswerRegions = regs
		}
		if out[i].AIMeta != nil {
			cp := *out[i].AIMeta
			cp.PositionWarning = warn
			out[i].AIMeta = &cp
		}
	}
	return out
}
