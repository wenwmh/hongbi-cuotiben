package pool

import (
	"context"
	"net/http"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type deletePreviewPayload struct {
	QuestionIDs []string `json:"questionIds"`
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

	// Constant-count parallel batch layers (zero N+1), backed by 0015 indexes.
	var (
		allItems     []sqlcgen.BatchPaperItemsByQuestionIDsRow
		allPQs       []sqlcgen.BatchPaperQuestionsByQuestionIDsRow
		directResIDs []string
		directMisIDs []string
	)
	if err := runParallel(ctx,
		func(c context.Context) error {
			var e error
			allItems, e = s.q.BatchPaperItemsByQuestionIDs(c, foundIDs)
			return e
		},
		func(c context.Context) error {
			var e error
			allPQs, e = s.q.BatchPaperQuestionsByQuestionIDs(c, foundIDs)
			return e
		},
		func(c context.Context) error {
			var e error
			directResIDs, e = s.q.BatchResultQuestionIDs(c, foundIDs)
			return e
		},
		func(c context.Context) error {
			var e error
			directMisIDs, e = s.q.BatchMistakeQuestionIDs(c, foundIDs)
			return e
		},
	); err != nil {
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
	var layer2 []func(context.Context) error
	if len(allPaperIDs) > 0 {
		layer2 = append(layer2,
			func(c context.Context) error {
				var e error
				paperRows, e = s.q.BatchPapersByIDs(c, allPaperIDs)
				return e
			},
			func(c context.Context) error {
				var e error
				batchRows, e = s.q.BatchBatchesByPaperIDs(c, allPaperIDs)
				return e
			},
		)
	}
	if len(itemIDs) > 0 {
		layer2 = append(layer2, func(c context.Context) error {
			var e error
			itemResIDs, e = s.q.BatchResultPaperItemIDs(c, itemIDs)
			return e
		})
	}
	if len(pqIDs) > 0 {
		layer2 = append(layer2,
			func(c context.Context) error {
				var e error
				pqResIDs, e = s.q.BatchResultPaperQuestionIDs(c, pqIDs)
				return e
			},
			func(c context.Context) error {
				var e error
				pqMisIDs, e = s.q.BatchMistakePaperQuestionIDs(c, pqIDs)
				return e
			},
		)
	}
	if err := runParallel(ctx, layer2...); err != nil {
		return err
	}

	batchIDs := make([]string, 0, len(batchRows))
	for _, b := range batchRows {
		batchIDs = append(batchIDs, b.ID)
	}
	if len(batchIDs) > 0 {
		if err := runParallel(ctx,
			func(c context.Context) error {
				var e error
				asgnRows, e = s.q.BatchAssignmentsByBatchIDs(c, batchIDs)
				return e
			},
			func(c context.Context) error {
				var e error
				subRows, e = s.q.BatchSubmissionsByBatchIDs(c, batchIDs)
				return e
			},
		); err != nil {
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
