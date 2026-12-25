package pool

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func (s *Service) handleDeleteQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	if !validateID(qid) {
		return errBad("数据校验失败")
	}

	qv := r.URL.Query()
	expectedUpdatedAt := strings.TrimSpace(qv.Get("expectedUpdatedAt"))
	if expectedUpdatedAt != "" {
		if _, ok := parseISOExpected(expectedUpdatedAt); !ok {
			return errBad("数据校验失败")
		}
	}
	detachUnused := false
	if rawDetach := strings.TrimSpace(qv.Get("detachUnused")); rawDetach != "" {
		switch strings.ToLower(rawDetach) {
		case "true", "1", "yes":
			detachUnused = true
		case "false", "0", "no":
			detachUnused = false
		default:
			return errBad("数据校验失败")
		}
	}

	// Pre-check ownership BEFORE acquiring any row locks (zero lock acquisition on 403).
	pre, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	retiredKeys, err := withLockOrderRetry(r.Context(), func() ([]string, error) {
		if detachUnused {
			return s.deleteQuestionDetachTx(r.Context(), actor, qid, expectedUpdatedAt)
		}
		return s.deleteQuestionDirectTx(r.Context(), actor, qid, expectedUpdatedAt)
	})
	if err != nil {
		return err
	}

	if len(retiredKeys) > 0 {
		s.cleanupRetiredFigureKeys(retiredKeys)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// lockQuestionWithVariantsForDeleteTx locks {qid} ∪ child variants in a single COLLATE "C"
// FOR UPDATE pass and verifies no concurrent child variant appeared after locking, preventing
// PG16 self-referential FK RI_FKey_setnull_del reverse-order AB-BA deadlocks.
func lockQuestionWithVariantsForDeleteTx(
	ctx context.Context, qtx *sqlcgen.Queries, qid string,
) (sqlcgen.LockQuestionsByIDsRow, error) {
	childIDs, err := qtx.ListVariantChildIDsByParent(ctx, &qid)
	if err != nil {
		return sqlcgen.LockQuestionsByIDsRow{}, err
	}
	lockIDs := sortedUnique(append([]string{qid}, childIDs...))
	lockedRows, err := qtx.LockQuestionsByIDs(ctx, lockIDs)
	if err != nil {
		return sqlcgen.LockQuestionsByIDsRow{}, err
	}
	lockedSet := make(map[string]struct{}, len(lockedRows))
	var live *sqlcgen.LockQuestionsByIDsRow
	for i := range lockedRows {
		lockedSet[lockedRows[i].ID] = struct{}{}
		if lockedRows[i].ID == qid {
			live = &lockedRows[i]
		}
	}
	if live == nil {
		return sqlcgen.LockQuestionsByIDsRow{}, errNotFound("记录不存在")
	}
	postChildIDs, err := qtx.ListVariantChildIDsByParent(ctx, &qid)
	if err != nil {
		return sqlcgen.LockQuestionsByIDsRow{}, err
	}
	for _, cid := range postChildIDs {
		if _, ok := lockedSet[cid]; !ok {
			return sqlcgen.LockQuestionsByIDsRow{}, errLockOrderRetry
		}
	}
	return *live, nil
}

func (s *Service) deleteQuestionDirectTx(ctx context.Context, actor Actor, qid, expectedUpdatedAt string) ([]string, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	live, err := lockQuestionWithVariantsForDeleteTx(ctx, qtx, qid)
	if err != nil {
		return nil, err
	}
	if err := requireOwnerOrAdmin(actor, live.OwnerID); err != nil {
		return nil, err
	}
	if err := assertExpectedUpdatedAt(expectedUpdatedAt, live.UpdatedAt, "题库题目"); err != nil {
		return nil, err
	}

	hist, err := qtx.HasQuestionDirectHistory(ctx, live.ID)
	if err != nil {
		return nil, err
	}
	if hist.HasItems || hist.HasPqs {
		return nil, errConflict("该题目已被试卷引用，无法删除")
	}
	if hist.HasResults {
		return nil, errConflict("该题目仍关联批改结果，删除会影响历史答卷")
	}
	if hist.HasMistakes {
		return nil, errConflict("该题目仍关联错题记录，删除会影响历史记录")
	}

	if err := qtx.DeleteSpatialRegionsByTargetIDs(ctx, []string{live.ID}); err != nil {
		return nil, err
	}
	// Explicitly clear child variant references while holding COLLATE "C" locks so RI_FKey_setnull_del hits 0 rows.
	if err := qtx.ClearVariantOfIDByParent(ctx, &live.ID); err != nil {
		return nil, err
	}
	if err := qtx.DeleteQuestionByID(ctx, live.ID); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	return collectQuestionFigureKeys(live.FigureImageKey, parseStructuredOptionsJSON(live.StructuredOptions), parsePartsJSON(live.Parts)), nil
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
