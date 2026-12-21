package pool

import (
	"net/http"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type deletePreviewPayload struct {
	QuestionIDs []string `json:"questionIds"`
}

func resolvePaperBlockReason(
	actor Actor,
	paper *sqlcgen.BatchPapersByIDsRow,
	paperBatches []sqlcgen.BatchBatchesByPaperIDsRow,
	asgnsByBatch map[string][]sqlcgen.BatchAssignmentsByBatchIDsRow,
	asgnSubsByAsgn map[string][]sqlcgen.BatchAssignmentSubsByAssignmentIDsRow,
	subsByBatch map[string][]sqlcgen.BatchSubmissionsByBatchIDsRow,
) string {
	if paper == nil {
		return "关联试卷状态异常"
	}
	if actor.Role != "admin" && paper.OwnerID != actor.ID {
		return "关联其他教师的试卷"
	}
	if paper.Status == "queued" || paper.Status == "extracting" {
		return "试卷《" + paper.Title + "》正在解析中"
	}
	for _, b := range paperBatches {
		if b.Published {
			return "关联已发布批次《" + b.Title + "》"
		}
	}
	for _, b := range paperBatches {
		for _, asgn := range asgnsByBatch[b.ID] {
			if asgn.Status == "open" {
				return "关联开放中作业《" + asgn.Title + "》"
			}
			aSubs := asgnSubsByAsgn[asgn.ID]
			for _, as := range aSubs {
				if as.State == "submitted" || as.State == "grading" {
					return "关联待批/批改中作业《" + asgn.Title + "》"
				}
			}
			if len(aSubs) > 0 {
				return "关联历史作业《" + asgn.Title + "》"
			}
		}
		for _, sub := range subsByBatch[b.ID] {
			if sub.Status == "queued" || sub.Status == "grading" {
				return "关联试卷《" + paper.Title + "》正在批改中"
			}
			if sub.Status == "done" {
				return "关联试卷《" + paper.Title + "》已有历史答卷"
			}
		}
	}
	return ""
}

func (s *Service) handleDeletePreview(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var payload deletePreviewPayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &payload); err != nil {
		return err
	}
	if len(payload.QuestionIDs) == 0 || len(payload.QuestionIDs) > 200 {
		return errBad("数据校验失败")
	}
	seen := make(map[string]struct{}, len(payload.QuestionIDs))
	uniqueIDs := make([]string, 0, len(payload.QuestionIDs))
	for _, qid := range payload.QuestionIDs {
		if !validateID(qid) {
			return errBad("数据校验失败")
		}
		if _, ok := seen[qid]; ok {
			continue
		}
		seen[qid] = struct{}{}
		uniqueIDs = append(uniqueIDs, qid)
	}

	ctx := r.Context()
	foundQs, err := s.q.BatchQuestionsForDeletePreview(ctx, uniqueIDs)
	if err != nil {
		return err
	}
	qByID := make(map[string]sqlcgen.BatchQuestionsForDeletePreviewRow, len(foundQs))
	for _, q := range foundQs {
		if err := requireOwnerOrAdmin(actor, q.OwnerID); err != nil {
			return err
		}
		qByID[q.ID] = q
	}

	foundIDs := make([]string, 0, len(foundQs))
	for _, qid := range uniqueIDs {
		if _, ok := qByID[qid]; ok {
			foundIDs = append(foundIDs, qid)
		}
	}
	if len(foundIDs) == 0 {
		s.bridge.WriteJSON(w, http.StatusOK, DeletePreviewResponse{
			Items:   []DeletePreviewItem{},
			Summary: DeletePreviewSummary{},
		})
		return nil
	}

	// Constant-count batch queries (zero N+1), backed by 0015 indexes.
	allItems, err := s.q.BatchPaperItemsByQuestionIDs(ctx, foundIDs)
	if err != nil {
		return err
	}
	allPQs, err := s.q.BatchPaperQuestionsByQuestionIDs(ctx, foundIDs)
	if err != nil {
		return err
	}
	directResIDs, err := s.q.BatchResultQuestionIDs(ctx, foundIDs)
	if err != nil {
		return err
	}
	directMisIDs, err := s.q.BatchMistakeQuestionIDs(ctx, foundIDs)
	if err != nil {
		return err
	}

	paperIDList := make([]string, 0, len(allItems)+len(allPQs))
	itemIDs := make([]string, 0, len(allItems))
	pqIDs := make([]string, 0, len(allPQs))
	for _, it := range allItems {
		paperIDList = append(paperIDList, it.PaperID)
		itemIDs = append(itemIDs, it.ID)
	}
	for _, pq := range allPQs {
		paperIDList = append(paperIDList, pq.PaperID)
		pqIDs = append(pqIDs, pq.ID)
	}
	allPaperIDs := sortedUnique(paperIDList)

	var (
		paperRows   []sqlcgen.BatchPapersByIDsRow
		batchRows   []sqlcgen.BatchBatchesByPaperIDsRow
		itemResIDs  []string
		pqResIDs    []string
		pqMisIDs    []string
		asgnRows    []sqlcgen.BatchAssignmentsByBatchIDsRow
		subRows     []sqlcgen.BatchSubmissionsByBatchIDsRow
		asgnSubRows []sqlcgen.BatchAssignmentSubsByAssignmentIDsRow
	)
	if len(allPaperIDs) > 0 {
		if paperRows, err = s.q.BatchPapersByIDs(ctx, allPaperIDs); err != nil {
			return err
		}
		if batchRows, err = s.q.BatchBatchesByPaperIDs(ctx, allPaperIDs); err != nil {
			return err
		}
	}
	if len(itemIDs) > 0 {
		if itemResIDs, err = s.q.BatchResultPaperItemIDs(ctx, itemIDs); err != nil {
			return err
		}
	}
	if len(pqIDs) > 0 {
		if pqResIDs, err = s.q.BatchResultPaperQuestionIDs(ctx, pqIDs); err != nil {
			return err
		}
		if pqMisIDs, err = s.q.BatchMistakePaperQuestionIDs(ctx, pqIDs); err != nil {
			return err
		}
	}

	batchIDs := make([]string, 0, len(batchRows))
	for _, b := range batchRows {
		batchIDs = append(batchIDs, b.ID)
	}
	if len(batchIDs) > 0 {
		if asgnRows, err = s.q.BatchAssignmentsByBatchIDs(ctx, batchIDs); err != nil {
			return err
		}
		if subRows, err = s.q.BatchSubmissionsByBatchIDs(ctx, batchIDs); err != nil {
			return err
		}
	}
	asgnIDs := make([]string, 0, len(asgnRows))
	for _, a := range asgnRows {
		asgnIDs = append(asgnIDs, a.ID)
	}
	if len(asgnIDs) > 0 {
		if asgnSubRows, err = s.q.BatchAssignmentSubsByAssignmentIDs(ctx, asgnIDs); err != nil {
			return err
		}
	}

	paperByID := make(map[string]*sqlcgen.BatchPapersByIDsRow, len(paperRows))
	for i := range paperRows {
		paperByID[paperRows[i].ID] = &paperRows[i]
	}
	batchesByPaper := make(map[string][]sqlcgen.BatchBatchesByPaperIDsRow)
	for _, b := range batchRows {
		if b.PaperID != nil && *b.PaperID != "" {
			batchesByPaper[*b.PaperID] = append(batchesByPaper[*b.PaperID], b)
		}
	}
	asgnsByBatch := make(map[string][]sqlcgen.BatchAssignmentsByBatchIDsRow)
	for _, a := range asgnRows {
		asgnsByBatch[a.BatchID] = append(asgnsByBatch[a.BatchID], a)
	}
	subsByBatch := make(map[string][]sqlcgen.BatchSubmissionsByBatchIDsRow)
	for _, sub := range subRows {
		subsByBatch[sub.BatchID] = append(subsByBatch[sub.BatchID], sub)
	}
	asgnSubsByAsgn := make(map[string][]sqlcgen.BatchAssignmentSubsByAssignmentIDsRow)
	for _, as := range asgnSubRows {
		asgnSubsByAsgn[as.AssignmentID] = append(asgnSubsByAsgn[as.AssignmentID], as)
	}

	paperBlockReason := make(map[string]string, len(allPaperIDs))
	for _, pid := range allPaperIDs {
		paperBlockReason[pid] = resolvePaperBlockReason(
			actor, paperByID[pid], batchesByPaper[pid], asgnsByBatch, asgnSubsByAsgn, subsByBatch,
		)
	}

	itemsByQ := make(map[string][]sqlcgen.BatchPaperItemsByQuestionIDsRow)
	for _, it := range allItems {
		itemsByQ[it.QuestionID] = append(itemsByQ[it.QuestionID], it)
	}
	pqsByQ := make(map[string][]sqlcgen.BatchPaperQuestionsByQuestionIDsRow)
	for _, pq := range allPQs {
		if pq.QuestionID != nil && *pq.QuestionID != "" {
			pqsByQ[*pq.QuestionID] = append(pqsByQ[*pq.QuestionID], pq)
		}
	}

	toSet := func(list []string) map[string]struct{} {
		m := make(map[string]struct{}, len(list))
		for _, v := range list {
			m[v] = struct{}{}
		}
		return m
	}
	resQSet := toSet(directResIDs)
	misQSet := toSet(directMisIDs)
	resItemSet := toSet(itemResIDs)
	resPQSet := toSet(pqResIDs)
	misPQSet := toSet(pqMisIDs)

	type slotInfo struct {
		paperID, no, createdAt string
		orderIndex             int32
	}
	previewItems := make([]DeletePreviewItem, 0, len(foundIDs))
	summary := DeletePreviewSummary{}

	for _, qid := range foundIDs {
		qItems := itemsByQ[qid]
		qPQs := pqsByQ[qid]
		_, hasDirectRes := resQSet[qid]
		_, hasDirectMis := misQSet[qid]
		hasPosRes, hasPosMis := false, false
		for _, it := range qItems {
			if _, ok := resItemSet[it.ID]; ok {
				hasPosRes = true
				break
			}
		}
		for _, pq := range qPQs {
			if _, ok := resPQSet[pq.ID]; ok {
				hasPosRes = true
			}
			if _, ok := misPQSet[pq.ID]; ok {
				hasPosMis = true
			}
		}

		slotMap := make(map[string]slotInfo, len(qItems)+len(qPQs))
		for _, pi := range qItems {
			slotMap[pi.ID] = slotInfo{pi.PaperID, pi.No, formatTime(pi.CreatedAt), pi.OrderIndex}
		}
		for _, pq := range qPQs {
			if _, ok := slotMap[pq.ID]; !ok {
				slotMap[pq.ID] = slotInfo{pq.PaperID, pq.No, formatTime(pq.CreatedAt), pq.OrderIndex}
			}
		}
		slots := make([]slotInfo, 0, len(slotMap))
		for _, sl := range slotMap {
			slots = append(slots, sl)
		}
		sort.Slice(slots, func(i, j int) bool {
			if slots[i].createdAt != slots[j].createdAt {
				return slots[i].createdAt < slots[j].createdAt
			}
			return slots[i].orderIndex < slots[j].orderIndex
		})

		refs := make([]DeletePreviewPaperRef, 0, len(slots))
		var firstBlockReason string
		for _, sl := range slots {
			br, known := paperBlockReason[sl.paperID]
			if !known {
				br = "关联试卷状态异常"
			}
			pRow := paperByID[sl.paperID]
			safeTitle := "未知试卷"
			if pRow != nil {
				if actor.Role != "admin" && pRow.OwnerID != actor.ID {
					safeTitle = "其他教师的试卷"
				} else {
					safeTitle = pRow.Title
				}
			}
			if br != "" && firstBlockReason == "" {
				firstBlockReason = br
			}
			refs = append(refs, DeletePreviewPaperRef{
				PaperID:     sl.paperID,
				Title:       safeTitle,
				No:          sl.no,
				Idle:        br == "",
				BlockReason: strPtrIfNonEmpty(br),
			})
		}

		previewText := CleanQuestionPreviewText(qByID[qid].StemLatex, 36)
		item := DeletePreviewItem{
			ID:          qid,
			UsageCount:  len(refs),
			StemPreview: previewText,
			Papers:      refs,
		}
		switch {
		case hasDirectRes || hasPosRes:
			item.Category = "blocked"
			item.Reason = strPtrIfNonEmpty("已有历史批改记录")
			summary.Blocked++
		case hasDirectMis || hasPosMis:
			item.Category = "blocked"
			item.Reason = strPtrIfNonEmpty("仍关联错题记录")
			summary.Blocked++
		case firstBlockReason != "":
			item.Category = "blocked"
			item.Reason = strPtrIfNonEmpty(firstBlockReason)
			summary.Blocked++
		case len(refs) > 0:
			item.Category = "detachable"
			summary.Detachable++
		default:
			item.Category = "direct"
			summary.Direct++
		}
		summary.Total++
		previewItems = append(previewItems, item)
	}

	s.bridge.WriteJSON(w, http.StatusOK, DeletePreviewResponse{
		Items:   previewItems,
		Summary: summary,
	})
	return nil
}
