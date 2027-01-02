package papers

import (
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type splitPartInput struct {
	No            string   `json:"no"`
	Kind          *string  `json:"kind"`
	MaxScore      float64  `json:"maxScore"`
	StemLatex     string   `json:"stemLatex"`
	OptionsJson   []string `json:"optionsJson"`
	AnswerLatex   string   `json:"answerLatex"`
	AnalysisLatex string   `json:"analysisLatex"`
}

type splitPaperQuestionRequest struct {
	Parts []splitPartInput `json:"parts"`
}

func (s *Service) handleSplitPaperQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	target, err := s.q.GetPaperQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	return s.execSplitPaperQuestion(w, r, actor, target.PaperID, target.ID)
}

func (s *Service) handleSplitPaperQuestionByPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	pid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	if _, err := s.readPaper(r.Context(), actor, pid); err != nil {
		return err
	}
	target, err := s.q.GetPaperQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("题目不存在")
		}
		return err
	}
	if target.PaperID != pid {
		return errNotFound("题目不存在")
	}
	return s.execSplitPaperQuestion(w, r, actor, pid, qid)
}

func (s *Service) execSplitPaperQuestion(w http.ResponseWriter, r *http.Request, actor Actor, pid, targetID string) error {
	var req splitPaperQuestionRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 4<<20, &req); err != nil {
		return err
	}
	if len(req.Parts) < 2 || len(req.Parts) > 12 {
		return errBadRequest("拆题需要提供 2 至 12 道子题")
	}
	for _, p := range req.Parts {
		if strings.TrimSpace(p.No) == "" || strings.TrimSpace(p.StemLatex) == "" || p.MaxScore < 0 || p.MaxScore > 100000 {
			return errBadRequest("数据校验失败")
		}
		if p.Kind != nil && !isValidQuestionKind(*p.Kind) {
			return errBadRequest("数据校验失败")
		}
	}

	type splitOutcome struct {
		rows    []PaperQuestionView
		retired []string
	}
	res, err := withLockOrderRetry(r.Context(), func() (splitOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return splitOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Global lock order:
		// batches(asc) -> papers -> questions(asc) -> assignments(asc) -> submissions(asc) -> paper_items(asc) -> paper_questions(asc) -> mistakes(asc)
		livePaper, batches, err := lockPaperBatchesTx(r.Context(), qtx, pid)
		if err != nil {
			return splitOutcome{}, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return splitOutcome{}, err
		}
		if livePaper.Status != "done" {
			return splitOutcome{}, errConflict("试卷尚未完成")
		}
		allInitial, err := qtx.ListPaperQuestionsByPaperID(r.Context(), pid)
		if err != nil {
			return splitOutcome{}, err
		}
		var initLive *sqlcgen.ListPaperQuestionsByPaperIDRow
		otherNos := make(map[string]bool, len(allInitial))
		for i := range allInitial {
			if allInitial[i].ID == targetID {
				initLive = &allInitial[i]
			} else {
				otherNos[NormalizeQuestionNo(allInitial[i].No)] = true
			}
		}
		if initLive == nil {
			return splitOutcome{}, errNotFound("题目不存在")
		}

		prepared, fps, err := prepareSplitParts(initLive, otherNos, req.Parts)
		if err != nil {
			return splitOutcome{}, err
		}
		// Pre-lock ALL related questions AND fingerprint candidates in COLLATE "C" order BEFORE locking assignments/submissions/items/pqs/mistakes!
		allInitItems, err := qtx.ListPaperItemsByPaperID(r.Context(), pid)
		if err != nil {
			return splitOutcome{}, err
		}
		var candQIDs []string
		if initLive.QuestionID != "" {
			candQIDs = append(candQIDs, initLive.QuestionID)
		}
		for _, it := range allInitItems {
			if it.ID == initLive.ID && it.QuestionID != "" {
				candQIDs = append(candQIDs, it.QuestionID)
			}
		}
		for _, fp := range uniqueNonEmptySorted(fps) {
			cands, err := qtx.ListVerifiedQuestionsByFingerprint(r.Context(), sqlcgen.ListVerifiedQuestionsByFingerprintParams{
				OwnerID: livePaper.OwnerID, ContentFingerprint: fp,
			})
			if err != nil {
				return splitOutcome{}, err
			}
			for _, c := range cands {
				candQIDs = append(candQIDs, c.ID)
			}
		}
		lockedQsMap := make(map[string]sqlcgen.LockQuestionsByIDsRow)
		if uniqQ := uniqueNonEmptySorted(candQIDs); len(uniqQ) > 0 {
			rows, err := qtx.LockQuestionsByIDs(r.Context(), uniqQ)
			if err != nil {
				return splitOutcome{}, err
			}
			for _, q := range rows {
				lockedQsMap[q.ID] = q
			}
		}

		if err := assertPaperBatchesNoHistoryTx(r.Context(), tx, qtx, livePaper, batches, splitPaperBlockedMsg); err != nil {
			return splitOutcome{}, err
		}

		// Lock paper_items (#10) once in global COLLATE "C" order.
		lockedPQs, err := qtx.LockPaperQuestionsByPaper(r.Context(), sqlcgen.LockPaperQuestionsByPaperParams{PaperID: pid, Column2: ""})
		if err != nil {
			return splitOutcome{}, err
		}
		itemByID := make(map[string]sqlcgen.PaperItem, len(lockedPQs))
		allSlotIDs := make([]string, 0, len(lockedPQs))
		for _, m := range lockedPQs {
			allSlotIDs = append(allSlotIDs, m.ID)
			itemByID[m.ID] = sqlcgen.PaperItem{
				ID: m.ID, PaperID: m.PaperID, QuestionID: m.QuestionID, OwnerID: m.OwnerID,
				OrderIndex: m.OrderIndex, No: m.No, MaxScore: m.MaxScore,
				PartScoresOverride: m.PartScoresOverride, RubricOverride: m.RubricOverride,
				CreatedAt: m.CreatedAt, UpdatedAt: m.ItemUpdatedAt,
			}
		}
		sort.Slice(lockedPQs, func(i, j int) bool {
			if lockedPQs[i].OrderIndex != lockedPQs[j].OrderIndex {
				return lockedPQs[i].OrderIndex < lockedPQs[j].OrderIndex
			}
			return lockedPQs[i].ID < lockedPQs[j].ID
		})
		targetIdx := -1
		times := []time.Time{livePaper.UpdatedAt}
		for i, row := range lockedPQs {
			times = append(times, row.UpdatedAt)
			if row.ID == targetID {
				targetIdx = i
			}
		}
		if targetIdx < 0 {
			return splitOutcome{}, errNotFound("题目不存在")
		}
		live := lockedPQs[targetIdx]
		if live.QuestionID != "" {
			if _, ok := lockedQsMap[live.QuestionID]; !ok {
				return splitOutcome{}, errLockOrderRetry
			}
		}
		if err := assertLockedSlotsNoHistoryTx(r.Context(), qtx, allSlotIDs, live.QuestionID, splitPaperBlockedMsg); err != nil {
			return splitOutcome{}, err
		}
		stamp := nextUpdatedAt(s.now(), times...)

		retired := make(map[string]struct{})
		for _, k := range collectFigureKeys(live.FigureImageKey, parseStructuredOptions(live.StructuredOptions), parseQuestionParts(live.Parts)) {
			retired[k] = struct{}{}
		}

		// Compact order_index on paper_items around split slot
		shift := int32(len(prepared) - 1)
		for i := len(lockedPQs) - 1; i > targetIdx; i-- {
			want := int32(i) + shift
			if lockedPQs[i].OrderIndex != want {
				if err := qtx.UpdatePaperItemOrder(r.Context(), sqlcgen.UpdatePaperItemOrderParams{
					ID: lockedPQs[i].ID, OrderIndex: want, UpdatedAt: stamp,
				}); err != nil {
					return splitOutcome{}, err
				}
			}
		}
		for i := 0; i < targetIdx; i++ {
			if lockedPQs[i].OrderIndex != int32(i) {
				if err := qtx.UpdatePaperItemOrder(r.Context(), sqlcgen.UpdatePaperItemOrderParams{
					ID: lockedPQs[i].ID, OrderIndex: int32(i), UpdatedAt: stamp,
				}); err != nil {
					return splitOutcome{}, err
				}
			}
		}

		inserted, firstInPlacePool, indexQIDs, affectedQIDs, err := writeSplitSlotsTx(
			r.Context(), qtx, livePaper, live, targetIdx, itemByID, prepared, lockedQsMap, retired, stamp,
		)
		if err != nil {
			return splitOutcome{}, err
		}
		// Refresh usage_count accurately from DB counts for all prelocked questions
		if err := refreshUsageFromLockMapTx(r.Context(), qtx, affectedQIDs, stamp, lockedQsMap); err != nil {
			return splitOutcome{}, err
		}
		if len(inserted) > 0 {
			if err := db.PruneStaleSpatialRegions(r.Context(), tx, derefStr(inserted[0].QuestionID), []string{live.ID, live.QuestionID}, pid); err != nil {
				return splitOutcome{}, err
			}
		}
		if err := qtx.TouchPaperUpdatedAt(r.Context(), sqlcgen.TouchPaperUpdatedAtParams{
			ID: pid, UpdatedAt: stamp,
		}); err != nil {
			return splitOutcome{}, err
		}
		if firstInPlacePool != nil {
			if err := syncLinkedMistakesTx(r.Context(), qtx, *firstInPlacePool, []string{live.ID}, stamp, retired, false); err != nil {
				return splitOutcome{}, err
			}
		}
		if len(indexQIDs) > 0 {
			if err := s.enqueueIndexVectorsTx(r.Context(), tx, uniqueNonEmptySorted(indexQIDs), pid, livePaper.OwnerID); err != nil {
				return splitOutcome{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return splitOutcome{}, err
		}
		var ret []string
		for k := range retired {
			ret = append(ret, k)
		}
		return splitOutcome{rows: inserted, retired: ret}, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(r.Context(), res.retired)
	s.bridge.WriteJSON(w, http.StatusOK, res.rows)
	return nil
}
