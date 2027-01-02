package grading

import (
	"context"
	"math"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func (s *Service) handleDeleteAnswerRegion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	targetIdx, ok := parseStrictUintIndex(chi.URLParam(r, "regionIndex"), assets.MaxAnswerRegions-1)
	if !ok {
		return errBadRequest("目标切片区域索引不存在")
	}
	expectedUpd := strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt"))
	expectedPageSet := strings.TrimSpace(r.URL.Query().Get("expectedRenderedPageSetId"))

	qr, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	sub, b, err := s.readSub(r.Context(), actor, qr.SubmissionID)
	if err != nil {
		return err
	}
	if err := s.checkResultWriteAllowedRead(
		r.Context(), b, sub.ID,
		"当前批次已发布成绩，请先撤回发布后再删除作答区域",
		"该答卷已发还给学生，无法删除作答区域",
	); err != nil {
		return err
	}
	if sub.Status != "done" || qr.Status == "regrading" {
		return errConflict("本题正在处理中")
	}
	if expectedUpd != "" && !updatedAtEqual(expectedUpd, qr.UpdatedAt) {
		return errConflict("该题作答区域已被其他操作修改，请刷新核对后再试")
	}
	if expectedPageSet != "" && derefStr(sub.RenderedPageSetID) != expectedPageSet {
		return errConflict("答卷页图已刷新，请重新加载后再操作")
	}
	existingRegs := parseAnswerRegions(qr.AnswerRegions)
	if targetIdx >= len(existingRegs) {
		return errBadRequest("目标切片区域索引不存在")
	}
	if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
		return err
	}

	existingSig := string(mustJSON(existingRegs))
	candRegs := make([]AnswerRegion, 0, len(existingRegs)-1)
	for i, reg := range existingRegs {
		if i != targetIdx {
			candRegs = append(candRegs, stripRegionWarning(reg))
		}
	}

	var nextSliceKey *string
	if len(candRegs) >= 1 {
		zeroPad := 0.0
		zeroMin := 0
		cropped, cErr := s.cropAnswerSlice(r.Context(), sub, candRegs, nil, nil, candRegs[0].Page, &zeroPad, &zeroMin)
		if cErr != nil {
			return sliceError(cErr)
		}
		if len(cropped) == 0 {
			return errBadRequest("剩余作答区域无法生成有效切片，请核对原卷页图后重试")
		}
		k := buildAnswerSliceKey(sub.ID, qr.QuestionNo)
		if err := s.store.Put(r.Context(), k, cropped); err != nil {
			return err
		}
		nextSliceKey = &k
	}

	type delRegOut struct {
		row       sqlcgen.QuestionResult
		oldSlice  *string
		oldExp    *string
		oldExpDet *string
	}
	out, err := withTransientRetry(r.Context(), func() (delRegOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return delRegOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions -> question_results
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return delRegOut{}, errNotFound("记录不存在")
			}
			return delRegOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return delRegOut{}, err
		}
		liveSub, err := qtx.LockSubmissionByID(r.Context(), sub.ID)
		if err != nil {
			return delRegOut{}, err
		}
		if liveSub.BatchID != liveBatch.ID {
			return delRegOut{}, errNotFound("答卷不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), qr.ID)
		if err != nil {
			return delRegOut{}, err
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, liveSub.ID,
			"当前批次已发布成绩，请先撤回发布后再删除作答区域",
			"该答卷已发还给学生，无法删除作答区域",
		); err != nil {
			return delRegOut{}, err
		}
		if liveSub.Status != "done" || live.Status == "regrading" {
			return delRegOut{}, errConflict("本题正在处理中")
		}
		if derefStr(liveSub.RenderedPageSetID) != derefStr(sub.RenderedPageSetID) {
			return delRegOut{}, errConflict("答卷页图已刷新，请重新加载后再操作")
		}
		if expectedUpd != "" && !updatedAtEqual(expectedUpd, live.UpdatedAt) {
			return delRegOut{}, errConflict("该题作答区域已被其他操作修改，请刷新核对后再试")
		}
		liveRegs := parseAnswerRegions(live.AnswerRegions)
		if !live.UpdatedAt.Equal(qr.UpdatedAt) || string(mustJSON(liveRegs)) != existingSig {
			return delRegOut{}, errConflict("作答区域已被其他操作更新，请刷新后重试")
		}
		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		nextRow := live
		nextRow.AiMeta = clearAIMetaPositionWarning(live.AiMeta)
		nextRow.UpdatedAt = ts
		if len(candRegs) >= 1 {
			primary := candRegs[0]
			pageSet := make(map[int]bool)
			nextPages := make([]int, 0, len(candRegs))
			for _, reg := range candRegs {
				if !pageSet[reg.Page] {
					pageSet[reg.Page] = true
					nextPages = append(nextPages, reg.Page)
				}
			}
			sort.Ints(nextPages)
			ay := math.Round((primary.BBox[1] + primary.BBox[3]) / 2)
			nextRow.Page = int32(primary.Page)
			nextRow.Pages = mustJSON(nextPages)
			nextRow.AnchorY = &ay
			nextRow.AnswerRegions = mustJSON(candRegs)
			nextRow.AnswerSliceKey = nextSliceKey
		} else {
			nextRow.AnchorY = nil
			nextRow.AnswerRegions = []byte("[]")
			nextRow.AnswerSliceKey = nil
		}
		savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
		if err != nil {
			return delRegOut{}, err
		}
		if err := syncAnswerSpatialRegionsTx(r.Context(), qtx, liveSub, savedRow.ID, candRegs, nextSliceKey, ts); err != nil {
			return delRegOut{}, err
		}
		if err := qtx.ClearSubmissionExports(r.Context(), sqlcgen.ClearSubmissionExportsParams{
			ID: liveSub.ID, UpdatedAt: nextUpdatedAt(s.now(), liveSub.UpdatedAt),
		}); err != nil {
			return delRegOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return delRegOut{}, err
		}
		return delRegOut{
			row: savedRow, oldSlice: live.AnswerSliceKey,
			oldExp: liveSub.ExportKey, oldExpDet: liveSub.ExportDetailedKey,
		}, nil
	})
	if err != nil {
		if nextSliceKey != nil {
			_ = s.store.Delete(context.Background(), *nextSliceKey)
		}
		return err
	}

	bg := context.Background()
	relUndo := s.undo.InvalidateResult(qr.ID)
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	slices := append([]releasedSliceEntry(nil), relUndo.Slices...)
	if out.oldSlice != nil && *out.oldSlice != derefStr(nextSliceKey) {
		slices = append(slices, releasedSliceEntry{Key: *out.oldSlice, ResultID: qr.ID})
	}
	s.cleanupRetiredAssets(bg, relUndo.Figures, relUndo.Corrections, slices, []string{b.OwnerID})
	s.bridge.WriteJSON(w, http.StatusOK, toQuestionResultView(out.row))
	return nil
}
