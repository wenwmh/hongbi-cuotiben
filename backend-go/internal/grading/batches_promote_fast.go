package grading

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func (s *Service) promoteFastTx(
	ctx context.Context,
	batchID, paperID, seedSubID string,
	req promotePaperReq,
	sources []SourceAsset,
	pageCount int,
) (map[string]any, []string, []string, error) {
	var retiredFigs, retiredCorrs []string
	res, err := withTransientRetry(ctx, func() (map[string]any, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		liveBatch, err := qtx.LockBatchByID(ctx, batchID)
		if err != nil {
			return nil, errConflict("批次不存在")
		}
		oldDraftID := liveBatch.PaperID
		oldAutoDraftQIDs := make(map[string]bool)
		if oldDraftID != nil {
			op, pErr := qtx.LockPaperByID(ctx, *oldDraftID)
			if pErr == nil && !isAutoDraftPaper(&op) {
				return nil, errConflict("当前批次已关联结构化试卷，请勿重复固化")
			}
			for _, qid := range collectPaperQuestionIDsTx(ctx, qtx, []string{*oldDraftID}) {
				oldAutoDraftQIDs[qid] = true
			}
			if len(oldAutoDraftQIDs) > 0 {
				qids := make([]string, 0, len(oldAutoDraftQIDs))
				for qid := range oldAutoDraftQIDs {
					qids = append(qids, qid)
				}
				sort.Strings(qids)
				if _, err := qtx.LockQuestionsByIDs(ctx, qids); err != nil {
					return nil, err
				}
			}
		}

		lockedSubs, err := qtx.LockSubmissionsByBatchID(ctx, liveBatch.ID)
		if err != nil {
			return nil, err
		}
		var liveSeed *sqlcgen.Submission
		rowsBySub := make(map[string][]sqlcgen.QuestionResult, len(lockedSubs))
		for i := range lockedSubs {
			if seedSubID != "" && lockedSubs[i].ID == seedSubID {
				liveSeed = &lockedSubs[i]
			}
			qrs, err := qtx.LockQuestionResultsBySubmissionID(ctx, lockedSubs[i].ID)
			if err != nil {
				return nil, err
			}
			rowsBySub[lockedSubs[i].ID] = qrs
		}
		if (!req.FromDraft || seedSubID != "") && (liveSeed == nil || liveSeed.Status != "done") {
			return nil, errConflict("源答卷状态已变更，请刷新后重试")
		}
		oldSlotIDsByNo := make(map[string][]string)
		if oldDraftID != nil {
			if _, err := qtx.LockPaperItemsByPaperID(ctx, *oldDraftID); err != nil {
				return nil, err
			}
			if oldPQs, oErr := qtx.ListPaperQuestionsByPaperID(ctx, *oldDraftID); oErr == nil {
				for _, opq := range oldPQs {
					nk := normalizeQuestionNo(opq.No)
					oldSlotIDsByNo[nk] = append(oldSlotIDsByNo[nk], opq.ID)
				}
			}
		}
		isRet := buildReturnedStudentCheckerTx(ctx, qtx, liveBatch)
		oldQIDList := make([]string, 0, len(oldAutoDraftQIDs))
		for qid := range oldAutoDraftQIDs {
			oldQIDList = append(oldQIDList, qid)
		}
		if err := prelockBatchSyncUsersAndMistakesTx(ctx, qtx, liveBatch.OwnerID, lockedSubs, rowsBySub, isRet, oldQIDList); err != nil {
			return nil, err
		}

		ownerMistakesRaw, err := qtx.ListMistakesByOwner(ctx, liveBatch.OwnerID)
		if err != nil {
			return nil, err
		}
		mistakeByResultID := make(map[string]MistakeRow, len(ownerMistakesRaw))
		for _, m := range mistakeSliceFromAny(ownerMistakesRaw) {
			if m.QuestionResultID != nil && *m.QuestionResultID != "" {
				mistakeByResultID[*m.QuestionResultID] = m
			}
		}

		ts := s.now()
		paperTitle := liveBatch.Title + " · 固化标准卷"
		if req.SourceKind == "draft" {
			paperTitle = liveBatch.Title + " · 草稿卷"
		}
		if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
			paperTitle = strings.TrimSpace(*req.Title)
		}

		type draftQ struct {
			id, oldSlotID, no, kind, stem, ans, analysis string
			maxScore                                     float64
			rubric                                       []RubricItem
			figureImageKey                               *string
		}
		var drafts []draftQ
		backfilledStepsByResultID := make(map[string][]StepScoreItem)
		if req.FromDraft {
			ds := parseDraftStandard(liveBatch.DraftStandard)
			if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
				return nil, errConflict("批次草稿标准已变更或尚未就绪，请刷新后重试")
			}
			mistakeByNoOcc := make(map[string]MistakeRow)
			collectFigMistakes := func(rows []sqlcgen.QuestionResult) {
				ordered := append([]sqlcgen.QuestionResult(nil), rows...)
				sort.Slice(ordered, func(i, j int) bool {
					if ordered[i].OrderIndex != ordered[j].OrderIndex {
						return ordered[i].OrderIndex < ordered[j].OrderIndex
					}
					return ordered[i].ID < ordered[j].ID
				})
				occByNo := make(map[string]int)
				for _, r := range ordered {
					nk := normalizeQuestionNo(r.QuestionNo)
					occ := occByNo[nk]
					occByNo[nk]++
					key := fmt.Sprintf("%s#%d", nk, occ)
					if _, exists := mistakeByNoOcc[key]; exists {
						continue
					}
					if m, ok := mistakeByResultID[r.ID]; ok && m.FigureImageKey != nil && *m.FigureImageKey != "" {
						mistakeByNoOcc[key] = m
					}
				}
			}
			if liveSeed != nil {
				collectFigMistakes(rowsBySub[liveSeed.ID])
			} else {
				for _, ls := range lockedSubs {
					collectFigMistakes(rowsBySub[ls.ID])
				}
			}
			seenNoCnt := make(map[string]int)
			for _, dq := range ds.Questions {
				nk := normalizeQuestionNo(dq.No)
				occ := seenNoCnt[nk]
				seenNoCnt[nk]++
				oldSID := ""
				if ids := oldSlotIDsByNo[nk]; occ < len(ids) {
					oldSID = ids[occ]
				}
				stem := strings.TrimSpace(dq.StemLatex)
				if stem == "" {
					stem = fmt.Sprintf("第 %s 题（从批次草稿标准固化，可在试卷校对台补全原题干）", dq.No)
				}
				rawIDs := make([]string, len(dq.Rubric))
				for i, rb := range dq.Rubric {
					rawIDs[i] = rb.ID
				}
				alloc := allocateUniqueIDs(rawIDs, "r-")
				rubric := make([]RubricItem, len(dq.Rubric))
				for i, rb := range dq.Rubric {
					rb.ID = alloc[i]
					rubric[i] = rb
				}
				var figKey *string
				if lm, ok := mistakeByNoOcc[fmt.Sprintf("%s#%d", nk, occ)]; ok {
					figKey = figurepolicy.ReusableImageKey("none", lm.FigureImageKey)
				}
				drafts = append(drafts, draftQ{
					id: uuid.NewString(), oldSlotID: oldSID, no: dq.No, kind: dq.Kind, maxScore: dq.MaxScore,
					stem: stem, ans: dq.AnswerLatex, analysis: dq.AnalysisLatex,
					rubric: rubric, figureImageKey: figKey,
				})
			}
		} else {
			seedRows := append([]sqlcgen.QuestionResult(nil), rowsBySub[liveSeed.ID]...)
			sort.Slice(seedRows, func(i, j int) bool {
				if seedRows[i].OrderIndex != seedRows[j].OrderIndex {
					return seedRows[i].OrderIndex < seedRows[j].OrderIndex
				}
				return naturalQuestionCompare(seedRows[i].QuestionNo, seedRows[j].QuestionNo) < 0
			})
			if len(seedRows) == 0 {
				return nil, errConflict("该答卷尚未生成题目结果，无法固化为标准试卷")
			}
			for _, r := range seedRows {
				if qno.IsPlaceholderQuestionNo(r.QuestionNo) {
					continue
				}
				stem := ""
				if r.WrongExcerptLatex != nil {
					stem = strings.TrimSpace(*r.WrongExcerptLatex)
				}
				if stem == "" {
					stem = fmt.Sprintf("第 %s 题（从「%s」批改结果固化，可在试卷校对台补全原题干）", r.QuestionNo, liveSeed.Label)
				}
				var rubric []RubricItem
				if !r.StepScoresOverridden {
					steps := parseStepScores(r.StepScores)
					rawIDs := make([]string, len(steps))
					for i, st := range steps {
						rawIDs[i] = st.StepID
					}
					alloc := allocateUniqueIDs(rawIDs, "r-")
					changedID := false
					nextSteps := make([]StepScoreItem, len(steps))
					for i, st := range steps {
						rubric = append(rubric, RubricItem{ID: alloc[i], Step: st.Step, Points: st.MaxScore})
						if st.StepID != alloc[i] {
							changedID = true
						}
						st.StepID = alloc[i]
						nextSteps[i] = st
					}
					if changedID && len(nextSteps) > 0 {
						backfilledStepsByResultID[r.ID] = nextSteps
					}
				}
				if rubric == nil {
					rubric = []RubricItem{}
				}
				var figKey *string
				if lm, ok := mistakeByResultID[r.ID]; ok {
					figKey = figurepolicy.ReusableImageKey("none", lm.FigureImageKey)
				}
				oldSID := derefStr(r.PaperItemID)
				if oldSID == "" {
					oldSID = derefStr(r.PaperQuestionID)
				}
				drafts = append(drafts, draftQ{
					id: uuid.NewString(), oldSlotID: oldSID, no: r.QuestionNo, kind: "written", maxScore: r.MaxScore,
					stem: stem, analysis: "", rubric: rubric, figureImageKey: figKey,
				})
			}
		}

		latexItems := make([]promotedPaperLatexItem, len(drafts))
		for i, dq := range drafts {
			latexItems[i] = promotedPaperLatexItem{
				No: dq.no, StemLatex: dq.stem, AnswerLatex: dq.ans, AnalysisLatex: dq.analysis,
			}
		}
		progressText := "已从批改结果固化"
		if req.SourceKind == "draft" {
			progressText = "已存为待入库草稿卷"
		}
		renderedFullLatex := renderPromotedPaperFullLatex(paperTitle, latexItems)
		paper, err := qtx.InsertPaper(ctx, sqlcgen.InsertPaperParams{
			ID: paperID, OwnerID: liveBatch.OwnerID, Title: paperTitle, Subject: req.Subject,
			SourceFiles: mustJSON(sources), AnswerFiles: []byte("[]"),
			PageCount: int32(pageCount), Status: "done", ProgressText: progressText,
			SourceKind: req.SourceKind, CreatedAt: ts, UpdatedAt: ts,
		})
		if err != nil {
			return nil, err
		}
		// Stems, answers, analyses, and rubrics promoted from AI draft standards or AI-graded
		// submissions have not yet been individually reviewed in the Paper Editor, so they MUST
		// enter the pool as "candidate" ("incomplete" when placeholder stems) rather than "verified".
		defaultPoolStatus := "candidate"
		pqByOldSlotID := make(map[string]*sourceQuestionInfo, len(drafts))
		pqsByNo := make(map[string][]*sourceQuestionInfo, len(drafts))
		for idx, dq := range drafts {
			itemPoolStatus := defaultPoolStatus
			if strings.Contains(dq.stem, "可在试卷校对台补全原题干") || strings.Contains(dq.stem, "自由直批占位") || strings.Contains(dq.stem, "纯答题卡占位") {
				itemPoolStatus = "incomplete"
			}
			ansSrc := "none"
			if strings.TrimSpace(dq.ans) != "" || strings.TrimSpace(dq.analysis) != "" {
				ansSrc = "ai_generated"
			}
			normText := papers.NormalizeLatexForSearch(dq.stem, nil)
			fp := papers.ComputeQuestionFingerprint(dq.kind, dq.stem, nil, nil, nil)
			if _, err := qtx.InsertQuestion(ctx, sqlcgen.InsertQuestionParams{
				ID: dq.id, OwnerID: liveBatch.OwnerID, PoolStatus: itemPoolStatus, Subject: req.Subject,
				Kind: dq.kind, DefaultMaxScore: dq.maxScore, StemLatex: dq.stem,
				OptionsJson: []byte("[]"), StructuredOptions: []byte("[]"), OptionLayout: "auto",
				Parts: []byte("[]"), AnswerLatex: dq.ans, AnalysisLatex: dq.analysis,
				AnswerSource: ansSrc, FigureKind: "none", FigureImageKey: dq.figureImageKey, FigureMode: "auto",
				KnowledgePoints: []byte("[]"), Rubric: mustJSON(dq.rubric),
				ContentFingerprint: fp, UsageCount: 1, NormalizedText: normText,
				EmbeddingSpace: "", CreatedAt: ts, UpdatedAt: ts,
			}); err != nil {
				return nil, err
			}
			if _, err := qtx.InsertPaperItem(ctx, sqlcgen.InsertPaperItemParams{
				ID: dq.id, PaperID: paperID, QuestionID: dq.id, OwnerID: liveBatch.OwnerID,
				OrderIndex: int32(idx), No: dq.no, MaxScore: dq.maxScore, CreatedAt: ts, UpdatedAt: ts,
			}); err != nil {
				return nil, err
			}
			qid := dq.id
			suppressAI := isUnverifiedAIQuestion(itemPoolStatus, ansSrc)
			slotAna := dq.analysis
			if suppressAI {
				slotAna = ""
			}
			info := &sourceQuestionInfo{
				ID: dq.id, PaperID: paperID, QuestionID: &qid, StemLatex: dq.stem,
				AnalysisLatex: slotAna, SuppressAIAnalysis: suppressAI, FigureImageKey: dq.figureImageKey,
				FigureMode: "auto", NormalizedText: normText, Rubric: dq.rubric,
			}
			if dq.oldSlotID != "" {
				pqByOldSlotID[dq.oldSlotID] = info
			}
			nk := normalizeQuestionNo(dq.no)
			pqsByNo[nk] = append(pqsByNo[nk], info)
		}

		matched := 0
		for _, ls := range lockedSubs {
			if ls.AnswerSheetWarning != nil {
				_ = qtx.ClearSubmissionAnswerSheetWarning(ctx, sqlcgen.ClearSubmissionAnswerSheetWarningParams{
					ID: ls.ID, UpdatedAt: ts,
				})
			}
			subRet := isRet(ls)
			subRows := append([]sqlcgen.QuestionResult(nil), rowsBySub[ls.ID]...)
			sort.Slice(subRows, func(i, j int) bool {
				if subRows[i].OrderIndex != subRows[j].OrderIndex {
					return subRows[i].OrderIndex < subRows[j].OrderIndex
				}
				return subRows[i].ID < subRows[j].ID
			})
			matchedSlotByRowID := make(map[string]*sourceQuestionInfo, len(subRows))
			usedNewSlot := make(map[string]bool, len(subRows))
			for _, row := range subRows {
				oldSID := derefStr(row.PaperItemID)
				if oldSID == "" {
					oldSID = derefStr(row.PaperQuestionID)
				}
				if oldSID != "" {
					if sl := pqByOldSlotID[oldSID]; sl != nil && !usedNewSlot[sl.ID] {
						matchedSlotByRowID[row.ID] = sl
						usedNewSlot[sl.ID] = true
					}
				}
			}
			for _, row := range subRows {
				if matchedSlotByRowID[row.ID] != nil {
					continue
				}
				for _, sl := range pqsByNo[normalizeQuestionNo(row.QuestionNo)] {
					if !usedNewSlot[sl.ID] {
						matchedSlotByRowID[row.ID] = sl
						usedNewSlot[sl.ID] = true
						break
					}
				}
			}
			for _, row := range subRows {
				q := matchedSlotByRowID[row.ID]
				next := row
				if bf, ok := backfilledStepsByResultID[row.ID]; ok {
					next.StepScores = mustJSON(bf)
				}
				if q != nil {
					id := q.ID
					next.PaperQuestionID = &id
					next.QuestionID = q.QuestionID
					next.PaperItemID = &id
					matched++
				} else {
					next.PaperQuestionID = nil
					next.QuestionID = nil
					next.PaperItemID = nil
				}
				next.UpdatedAt = nextUpdatedAt(ts, row.UpdatedAt)
				savedRow, err := upsertQuestionResultTx(ctx, qtx, next)
				if err != nil {
					return nil, err
				}
				if q == nil {
					unbindDetachedQuestionOnMistakeTx(ctx, qtx, liveBatch.OwnerID, row, false, oldAutoDraftQIDs)
				}
				if _, err := syncMistakeTx(ctx, qtx, syncMistakeOpts{
					OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: q,
					Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
				}); err != nil {
					return nil, err
				}
				if subRet && ls.StudentID != nil {
					if q == nil {
						unbindDetachedQuestionOnMistakeTx(ctx, qtx, *ls.StudentID, row, true, oldAutoDraftQIDs)
					}
					if _, err := syncMistakeTx(ctx, qtx, syncMistakeOpts{
						OwnerID: *ls.StudentID, Result: savedRow, Slot: q,
						HideAnalysis: !liveBatch.Published || !liveBatch.ShowAnswers,
						Now:          ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
					}); err != nil {
						return nil, err
					}
				}
			}
		}

		nextDraft := liveBatch.DraftStandard
		if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && (ds.Status == "solving" || ds.Status == "generating") {
			nextDraft = nil
		}
		updatedBatch, err := qtx.UpdateBatch(ctx, sqlcgen.UpdateBatchParams{
			ID: liveBatch.ID, Title: liveBatch.Title, PaperID: &paper.ID,
			ProviderID: liveBatch.ProviderID, PromptTemplateID: liveBatch.PromptTemplateID,
			HighRes: liveBatch.HighRes, SolveBeforeGrade: liveBatch.SolveBeforeGrade,
			RecheckMode: liveBatch.RecheckMode, Instructions: liveBatch.Instructions,
			Published: liveBatch.Published, ShowAnswers: liveBatch.ShowAnswers, DraftStandard: nextDraft,
		})
		if err != nil {
			return nil, err
		}
		if oldDraftID != nil {
			if err := cleanupOrphanedAutoDraftPaperTx(ctx, qtx, oldDraftID, liveBatch.ID, ts, &retiredFigs); err != nil {
				return nil, err
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return map[string]any{
			"paper":         toPaperView(paper, renderedFullLatex),
			"questionCount": len(drafts),
			"batch":         toBatchView(updatedBatch, false),
			"matched":       matched,
		}, nil
	})
	return res, retiredFigs, retiredCorrs, err
}
