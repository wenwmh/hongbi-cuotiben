package papers

import (
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type mergePaperQuestionsRequest struct {
	QuestionIDs     []string `json:"questionIds"`
	No              *string  `json:"no"`
	MaxScore        *float64 `json:"maxScore"`
	DedupSharedStem *bool    `json:"dedupSharedStem"`
}

func (s *Service) handleMergePaperQuestions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	pid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req mergePaperQuestionsRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 2<<20, &req); err != nil {
		return err
	}
	idSet := make(map[string]bool, len(req.QuestionIDs))
	for _, qid := range req.QuestionIDs {
		if !validIDRe.MatchString(qid) {
			return errBadRequest("数据校验失败")
		}
		idSet[qid] = true
	}
	if len(idSet) != len(req.QuestionIDs) || len(idSet) < 2 || len(idSet) > 50 {
		return errBadRequest("请至少选择 2 道不同的题目进行合并")
	}
	if req.MaxScore != nil && (*req.MaxScore < 0 || *req.MaxScore > 1000) {
		return errBadRequest("数据校验失败")
	}
	prePaper, err := s.readPaper(r.Context(), actor, pid)
	if err != nil {
		return err
	}
	autoEmbed := s.autoLocalEmbedEnabled(r.Context(), prePaper.OwnerID)

	type mergeOutcome struct {
		view        PaperQuestionView
		retiredKeys []string
	}
	out, err := withLockOrderRetry(r.Context(), func() (mergeOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return mergeOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Strict global lock order:
		// batches(asc) -> papers -> questions(asc) -> assignments(asc) -> submissions(asc) -> paper_items(all, asc) -> paper_questions(all, asc) -> mistakes(asc)
		livePaper, batches, err := lockPaperBatchesTx(r.Context(), qtx, pid)
		if err != nil {
			return mergeOutcome{}, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return mergeOutcome{}, err
		}
		if livePaper.Status != "done" {
			return mergeOutcome{}, errConflict("试卷尚未完成")
		}
		all, err := qtx.ListPaperQuestionsByPaperID(r.Context(), pid)
		if err != nil {
			return mergeOutcome{}, err
		}
		var positions []int
		var picked []sqlcgen.ListPaperQuestionsByPaperIDRow
		var remOutside []sqlcgen.ListPaperQuestionsByPaperIDRow
		for i, row := range all {
			if idSet[row.ID] {
				positions = append(positions, i)
				picked = append(picked, row)
			} else {
				remOutside = append(remOutside, row)
			}
		}
		if len(picked) != len(idSet) {
			return mergeOutcome{}, errBadRequest("部分题目不存在或不属于当前试卷")
		}
		for i := 1; i < len(positions); i++ {
			if positions[i] != positions[i-1]+1 {
				return mergeOutcome{}, errBadRequest("只能合并相邻连续的题目")
			}
		}

		pickedNos := make([]string, len(picked))
		for i, q := range picked {
			pickedNos[i] = q.No
		}
		remNos := make([]string, len(remOutside))
		for i, q := range remOutside {
			remNos[i] = q.No
		}
		targetNo := inferMergedQuestionNo(pickedNos, remNos)
		if req.No != nil && strings.TrimSpace(*req.No) != "" {
			targetNo = strings.TrimSpace(*req.No)
		}
		for _, rRow := range remOutside {
			if NormalizeQuestionNo(rRow.No) == NormalizeQuestionNo(targetNo) {
				return mergeOutcome{}, errBadRequest("合并后的题号与现有题目冲突")
			}
		}

		first, rest := picked[0], picked[1:]
		mc, err := buildMergedContent(picked, req, autoEmbed)
		if err != nil {
			return mergeOutcome{}, err
		}
		resolvedMaxScore, normStem, normJSON, normStruct, normLayout := mc.resolvedMaxScore, mc.normStem, mc.normJSON, mc.normStruct, mc.normLayout
		mergedParts, mergedAns, mergedAna, ansSrc, figKind := mc.mergedParts, mc.mergedAns, mc.mergedAna, mc.ansSrc, mc.figKind
		diagramSpec, cleanSvg, figTikz, figCap, figImg, figMode := mc.diagramSpec, mc.cleanSvg, mc.figTikz, mc.figCap, mc.figImg, mc.figMode
		mergedKP, combinedRubric, fp, normText := mc.mergedKP, mc.combinedRubric, mc.fp, mc.normText
		textUnchanged, embVec, embSpace := mc.textUnchanged, mc.embVec, mc.embSpace

		// Pre-lock ALL picked questionIds + fingerprint candidates in COLLATE "C" order BEFORE locking assignments/submissions/items/pqs!
		allItems, err := qtx.ListPaperItemsByPaperID(r.Context(), pid)
		if err != nil {
			return mergeOutcome{}, err
		}
		pickedNoSet := make(map[string]bool, len(picked))
		var pickedQIDs []string
		for _, q := range picked {
			pickedNoSet[q.No] = true
			if q.QuestionID != nil && *q.QuestionID != "" {
				pickedQIDs = append(pickedQIDs, *q.QuestionID)
			}
		}
		var relatedItemIDs []string
		for _, it := range allItems {
			if idSet[it.ID] || pickedNoSet[it.No] {
				relatedItemIDs = append(relatedItemIDs, it.ID)
				if it.QuestionID != "" {
					pickedQIDs = append(pickedQIDs, it.QuestionID)
				}
			}
		}
		for _, q := range picked {
			relatedItemIDs = append(relatedItemIDs, q.ID)
		}
		qIDsToLock := append([]string(nil), pickedQIDs...)
		if first.QuestionID != nil && *first.QuestionID != "" && fp != "" {
			cands, err := qtx.ListVerifiedQuestionsByFingerprint(r.Context(), sqlcgen.ListVerifiedQuestionsByFingerprintParams{
				OwnerID: livePaper.OwnerID, ContentFingerprint: fp,
			})
			if err != nil {
				return mergeOutcome{}, err
			}
			for _, c := range cands {
				qIDsToLock = append(qIDsToLock, c.ID)
			}
		}
		lockedQsMap := make(map[string]sqlcgen.LockQuestionsByIDsRow)
		if uniqQ := uniqueNonEmptySorted(qIDsToLock); len(uniqQ) > 0 {
			rows, err := qtx.LockQuestionsByIDs(r.Context(), uniqQ)
			if err != nil {
				return mergeOutcome{}, err
			}
			for _, q := range rows {
				lockedQsMap[q.ID] = q
			}
		}

		if err := assertPaperIdleTx(r.Context(), qtx, livePaper, batches, "试卷存在已发布批次或待批/批改中作业，无法直接合并题目。请新建试卷或在无历史答卷/错题的新版本中再合并题目。"); err != nil {
			return mergeOutcome{}, err
		}
		// Lock FULL paper paper_items (table 6) -> paper_questions (table 7) in COLLATE "C" order
		if _, err := qtx.LockPaperItemsByPaper(r.Context(), sqlcgen.LockPaperItemsByPaperParams{PaperID: pid, Column2: ""}); err != nil {
			return mergeOutcome{}, err
		}
		if _, err := qtx.LockPaperQuestionsByPaper(r.Context(), sqlcgen.LockPaperQuestionsByPaperParams{PaperID: pid, Column2: ""}); err != nil {
			return mergeOutcome{}, err
		}
		relItemIDs := uniqueNonEmptySorted(relatedItemIDs)
		pickedPQIDs := uniqueNonEmptySorted(req.QuestionIDs)
		hist, err := qtx.CheckPaperPositionHistory(r.Context(), sqlcgen.CheckPaperPositionHistoryParams{
			Column1: relItemIDs, Column2: pickedPQIDs,
		})
		if err != nil {
			return mergeOutcome{}, err
		}
		if hist.HasResults || hist.HasMistakes {
			return mergeOutcome{}, errConflict("所选题目已关联历史答卷或错题，不能直接合并。请新建试卷或在无历史答卷/错题的新版本中再合并题目。")
		}

		times := []time.Time{livePaper.UpdatedAt}
		for _, q := range picked {
			times = append(times, q.UpdatedAt)
		}
		stamp := nextUpdatedAt(s.now(), times...)

		mergedQID := first.QuestionID
		var mergedPoolUp *sqlcgen.UpsertQuestionRow
		var indexQIDs []string
		if mergedQID != nil && *mergedQID != "" {
			oldPool, ok := lockedQsMap[*mergedQID]
			var qHist sqlcgen.CheckQuestionHistoryRow
			if ok {
				qHist, err = qtx.CheckQuestionHistory(r.Context(), &oldPool.ID)
				if err != nil {
					return mergeOutcome{}, err
				}
			}
			if ok && oldPool.UsageCount <= 1 && !qHist.HasResults && !qHist.HasMistakes {
				up, err := qtx.UpsertQuestion(r.Context(), sqlcgen.UpsertQuestionParams{
					ID: oldPool.ID, OwnerID: oldPool.OwnerID, PoolStatus: oldPool.PoolStatus, Subject: oldPool.Subject,
					Kind: first.Kind, DefaultMaxScore: resolvedMaxScore, StemLatex: normStem,
					OptionsJson: mustJSON(normJSON), StructuredOptions: mustJSON(normStruct), OptionLayout: normLayout,
					Parts: mustJSON(mergedParts), AnswerLatex: mergedAns, AnalysisLatex: mergedAna,
					AnswerSource: ansSrc, FigureKind: figKind, DiagramSpec: diagramSpec,
					FigureSvg: cleanSvg, FigureTikz: figTikz, FigureCaption: figCap, FigureImageKey: figImg,
					FigureMode: figMode, KnowledgePoints: mustJSON(nonNilStrings(mergedKP)), Rubric: mustJSON(nonNilRubric(combinedRubric)),
					ContentFingerprint: fp, VariantOfID: oldPool.VariantOfID, UsageCount: oldPool.UsageCount,
					NormalizedText: normText, Column28: embVec, EmbeddingSpace: embSpace,
					CreatedAt: oldPool.CreatedAt, UpdatedAt: nextUpdatedAt(stamp, oldPool.UpdatedAt), Column32: textUnchanged,
				})
				if err != nil {
					return mergeOutcome{}, err
				}
				mergedPoolUp = &up
				lockedQsMap[up.ID] = upsertedQuestionToLockRow(up)
				if !textUnchanged {
					indexQIDs = append(indexQIDs, up.ID)
				}
			} else {
				createdQ, reused, err := findOrCreatePoolQuestionPrelockedTx(
					r.Context(), qtx, livePaper.OwnerID, livePaper.Subject, livePaper.SourceKind,
					first.Kind, resolvedMaxScore, normStem, normJSON, normStruct, normLayout, mergedParts,
					mergedAns, mergedAna, ansSrc, figKind, diagramSpec, cleanSvg, figTikz, figCap, figImg, figMode,
					mergedKP, combinedRubric, fp, normText, embVec, embSpace, stamp, lockedQsMap,
				)
				if err != nil {
					return mergeOutcome{}, err
				}
				idCopy := createdQ.ID
				mergedQID = &idCopy
				if !reused {
					indexQIDs = append(indexQIDs, createdQ.ID)
				}
			}
		}

		var restTargets, retiredKeys []string
		keptKeys := make(map[string]bool)
		for _, k := range collectFigureKeys(figImg, normStruct, mergedParts) {
			keptKeys[k] = true
		}
		for _, q := range picked {
			for _, k := range collectFigureKeys(q.FigureImageKey, parseStructuredOptions(q.StructuredOptions), parseQuestionParts(q.Parts)) {
				if !keptKeys[k] {
					retiredKeys = append(retiredKeys, k)
				}
			}
		}
		// Delete rest paper_items (table 6) BEFORE paper_questions (table 7)
		for _, rq := range rest {
			restTargets = append(restTargets, rq.ID, derefStr(rq.QuestionID))
			if err := qtx.DeletePaperItemByID(r.Context(), rq.ID); err != nil {
				return mergeOutcome{}, err
			}
		}
		if mergedQID != nil && *mergedQID != "" {
			if _, err := qtx.UpsertPaperItem(r.Context(), sqlcgen.UpsertPaperItemParams{
				ID: first.ID, PaperID: pid, QuestionID: *mergedQID, OwnerID: livePaper.OwnerID,
				OrderIndex: first.OrderIndex, No: targetNo, MaxScore: resolvedMaxScore,
				PartScoresOverride: nil, RubricOverride: nil, CreatedAt: first.CreatedAt, UpdatedAt: stamp,
			}); err != nil {
				return mergeOutcome{}, err
			}
		}
		for _, rq := range rest {
			if err := qtx.DeletePaperQuestionByID(r.Context(), rq.ID); err != nil {
				return mergeOutcome{}, err
			}
		}
		if err := deleteSpatialRegionsForTargetsTx(r.Context(), qtx, restTargets, pid); err != nil {
			return mergeOutcome{}, err
		}

		savedPQ, err := qtx.UpsertPaperQuestion(r.Context(), sqlcgen.UpsertPaperQuestionParams{
			ID: first.ID, PaperID: pid, OwnerID: livePaper.OwnerID, QuestionID: mergedQID,
			OrderIndex: first.OrderIndex, No: targetNo, Kind: first.Kind, MaxScore: resolvedMaxScore,
			StemLatex: normStem, OptionsJson: mustJSON(normJSON), StructuredOptions: mustJSON(normStruct),
			OptionLayout: normLayout, Parts: mustJSON(mergedParts), AnswerLatex: mergedAns, AnalysisLatex: mergedAna,
			AnswerSource: ansSrc, FigureKind: figKind, DiagramSpec: diagramSpec, FigureSvg: cleanSvg,
			FigureTikz: figTikz, FigureCaption: figCap, FigureImageKey: figImg, FigureMode: figMode,
			KnowledgePoints: mustJSON(nonNilStrings(mergedKP)), Rubric: mustJSON(nonNilRubric(combinedRubric)),
			NormalizedText: normText, Column27: embVec, EmbeddingSpace: embSpace,
			CreatedAt: first.CreatedAt, UpdatedAt: stamp, Column31: textUnchanged,
		})
		if err != nil {
			return mergeOutcome{}, err
		}
		if err := pruneStaleSpatialRegionsTx(r.Context(), qtx, []string{savedPQ.ID, derefStr(first.QuestionID), derefStr(mergedQID)}, pid, figImg, normStruct, mergedParts); err != nil {
			return mergeOutcome{}, err
		}
		allAffectedQIDs := append(pickedQIDs, derefStr(mergedQID))
		if err := refreshUsageFromLockMapTx(r.Context(), qtx, allAffectedQIDs, stamp, lockedQsMap); err != nil {
			return mergeOutcome{}, err
		}

		view := rowToPQView(savedPQ)
		// Reorder remaining slots (paper_items FIRST, paper_questions SECOND) STRICTLY BEFORE mistakes (table 8)!
		remaining, err := qtx.ListPaperQuestionsByPaperID(r.Context(), pid)
		if err != nil {
			return mergeOutcome{}, err
		}
		allNat := len(remaining) > 1
		for _, row := range remaining {
			if !hasNaturalQuestionOrder(row.No) {
				allNat = false
				break
			}
		}
		if allNat {
			sort.SliceStable(remaining, func(i, j int) bool {
				return ComparePaperQuestionNos(remaining[i].No, remaining[j].No) < 0
			})
		}
		changed := make([]bool, len(remaining))
		for i, row := range remaining {
			if row.OrderIndex != int32(i) {
				changed[i] = true
				remaining[i].OrderIndex = int32(i)
				if row.ID == view.ID {
					view.OrderIndex = int32(i)
				}
			}
		}
		if err := syncPaperItemOrderTx(r.Context(), qtx, pid, remaining, stamp); err != nil {
			return mergeOutcome{}, err
		}
		for i, row := range remaining {
			if changed[i] {
				if err := qtx.UpdatePaperQuestionOrder(r.Context(), sqlcgen.UpdatePaperQuestionOrderParams{
					ID: row.ID, OrderIndex: row.OrderIndex, UpdatedAt: stamp,
				}); err != nil {
					return mergeOutcome{}, err
				}
			}
		}
		if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
			ID: pid, FullLatex: renderPaperFullLatex(livePaper.Title, remaining), UpdatedAt: stamp,
		}); err != nil {
			return mergeOutcome{}, err
		}
		// Table 8 (mistakes) ALWAYS LAST!
		if mergedPoolUp != nil {
			if err := syncLinkedMistakesTx(r.Context(), qtx, *mergedPoolUp, []string{first.ID}, stamp, make(map[string]struct{}), autoEmbed); err != nil {
				return mergeOutcome{}, err
			}
		}
		if len(indexQIDs) > 0 {
			if err := s.enqueueIndexVectorsTx(r.Context(), tx, uniqueNonEmptySorted(indexQIDs), pid, livePaper.OwnerID); err != nil {
				return mergeOutcome{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return mergeOutcome{}, err
		}
		return mergeOutcome{view: view, retiredKeys: retiredKeys}, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(r.Context(), out.retiredKeys)
	s.bridge.WriteJSON(w, http.StatusOK, out.view)
	return nil
}
