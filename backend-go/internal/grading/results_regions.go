package grading

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func (s *Service) handleGetResultSlice(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "private, no-store")
	actor, err := s.bridge.Authenticate(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var regionIdx *int
	if r.URL.Query().Has("region") {
		rawReg := r.URL.Query().Get("region")
		n, ok := parseStrictUintIndex(rawReg, assets.MaxAnswerRegions-1)
		if !ok {
			return errBadRequest("数据校验失败")
		}
		regionIdx = &n
	}
	version := strings.TrimSpace(r.URL.Query().Get("v"))
	if len(version) > 512 {
		return errBadRequest("数据校验失败")
	}

	qr, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	sub, err := s.q.GetSubmissionByID(r.Context(), qr.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	batch, err := s.q.GetBatchByID(r.Context(), sub.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}

	checkAccess := func() error {
		if actor.Role != "student" {
			return checkOwner(actor, batch.OwnerID)
		}
		allowed, err := s.q.CanStudentReadResultSlice(r.Context(), sqlcgen.CanStudentReadResultSliceParams{ID: rid, Column2: actor.ID, UpdatedAt: qr.UpdatedAt})
		if err != nil {
			return err
		}
		if !allowed {
			return errForbidden("没有权限")
		}
		return nil
	}
	if err := checkAccess(); err != nil {
		return err
	}
	regions := parseAnswerRegions(qr.AnswerRegions)
	storedKey := derefStr(qr.AnswerSliceKey)
	if len(regions) > 3 && !strings.HasSuffix(storedKey, assets.CoveredSliceSuffix) {
		storedKey = ""
	}
	variant := "all"
	if regionIdx != nil {
		variant = strconv.Itoa(*regionIdx)
	}
	etag := `"slice-v2-` + variant + "-" + formatTime(qr.UpdatedAt) + `"`
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusNotModified)
		return nil
	}

	var data []byte
	if regionIdx == nil && storedKey != "" && s.store != nil {
		if stored, gErr := s.store.Get(r.Context(), storedKey, maxSliceBytes); gErr == nil && len(stored) > 0 {
			data = stored
		}
	}
	if len(data) == 0 {
		cropped, cErr := s.cropAnswerSlice(r.Context(), sub, regions, regionIdx, qr.AnchorY, int(qr.Page), nil, nil)
		if cErr != nil {
			return sliceError(cErr)
		}
		if len(cropped) == 0 {
			return errNotFound("该题暂无可裁切的作答切片")
		}
		data = cropped
	}

	if actor.Role == "student" {
		if err := checkAccess(); err != nil {
			return err
		}
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")

	w.Header().Set("ETag", etag)
	w.Header().Set("Content-Type", "image/webp")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
	return nil
}

type recropSliceReq struct {
	Page                      int        `json:"page"`
	BBox                      [4]float64 `json:"bbox"`
	RegionIndex               *int       `json:"regionIndex"`
	ExpectedUpdatedAt         *string    `json:"expectedUpdatedAt"`
	ExpectedRenderedPageSetID *string    `json:"expectedRenderedPageSetId"`
}

func validateFigureBBox(b [4]float64) error {
	for _, v := range b {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1000 {
			return errBadRequest("数据校验失败")
		}
	}
	if b[2] <= b[0]+10 || b[3] <= b[1]+10 {
		return errBadRequest("裁剪框宽高过小")
	}
	return nil
}

func stripRegionWarning(reg AnswerRegion) AnswerRegion {
	reg.Warning = ""
	return reg
}

func clearAIMetaPositionWarning(raw []byte) []byte {
	if isNullJSON(raw) {
		return raw
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return raw
	}
	if _, ok := m["positionWarning"]; !ok {
		return raw
	}
	delete(m, "positionWarning")
	return mustJSON(m)
}

func (s *Service) handleRecropSlice(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req recropSliceReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	if req.Page < 1 || req.Page > 200 {
		return errBadRequest("数据校验失败")
	}
	if err := validateFigureBBox(req.BBox); err != nil {
		return err
	}
	if req.RegionIndex != nil && (*req.RegionIndex < 0 || *req.RegionIndex >= assets.MaxAnswerRegions) {
		return errBadRequest("目标切片区域索引不存在")
	}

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
		"当前批次已发布成绩，请先撤回发布后再调整作答区域",
		"该答卷已发还给学生，无法调整作答区域",
	); err != nil {
		return err
	}
	if sub.Status != "done" || qr.Status == "regrading" {
		return errConflict("本题正在处理中")
	}
	if req.ExpectedUpdatedAt != nil && !updatedAtEqual(*req.ExpectedUpdatedAt, qr.UpdatedAt) {
		return errConflict("该题作答区域已被其他操作修改，请刷新核对后再试")
	}
	if req.ExpectedRenderedPageSetID != nil && derefStr(sub.RenderedPageSetID) != *req.ExpectedRenderedPageSetID {
		return errConflict("答卷页图已刷新，请重新加载后再框选")
	}
	if sub.PageCount <= 0 || req.Page > int(sub.PageCount) {
		return errBadRequest("目标页码超出答卷总页数")
	}
	existingRegs := parseAnswerRegions(qr.AnswerRegions)
	if req.RegionIndex != nil && (*req.RegionIndex > len(existingRegs) || *req.RegionIndex >= assets.MaxAnswerRegions) {
		return errBadRequest("目标切片区域索引不存在")
	}
	if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
		return err
	}

	buildNext := func(regs []AnswerRegion) []AnswerRegion {
		if req.RegionIndex == nil {
			return []AnswerRegion{{Page: req.Page, BBox: req.BBox, Kind: "work", Source: "teacher"}}
		}
		idx := *req.RegionIndex
		if idx < len(regs) {
			out := make([]AnswerRegion, len(regs))
			for i, reg := range regs {
				if i == idx {
					kind := reg.Kind
					if kind == "" {
						kind = "work"
					}
					out[i] = AnswerRegion{Page: req.Page, BBox: req.BBox, Kind: kind, Source: "teacher"}
				} else {
					out[i] = stripRegionWarning(reg)
				}
			}
			return out
		}
		if idx == len(regs) && len(regs) < assets.MaxAnswerRegions {
			out := make([]AnswerRegion, 0, len(regs)+1)
			for _, reg := range regs {
				out = append(out, stripRegionWarning(reg))
			}
			out = append(out, AnswerRegion{Page: req.Page, BBox: req.BBox, Kind: "work", Source: "teacher"})
			return out
		}
		return []AnswerRegion{{Page: req.Page, BBox: req.BBox, Kind: "work", Source: "teacher"}}
	}

	existingSig := string(mustJSON(existingRegs))
	candRegs := buildNext(existingRegs)
	zeroPad := 0.0
	zeroMin := 0
	cropped, err := s.cropAnswerSlice(r.Context(), sub, candRegs, nil, nil, req.Page, &zeroPad, &zeroMin)
	if err != nil {
		return sliceError(err)
	}
	if len(cropped) == 0 {
		return errConflict("未生成有效作答切片")
	}

	nextSliceKey := buildAnswerSliceKey(sub.ID, qr.QuestionNo)
	if err := s.store.Put(r.Context(), nextSliceKey, cropped); err != nil {
		return err
	}

	type recropOut struct {
		row       sqlcgen.QuestionResult
		oldSlice  *string
		oldExp    *string
		oldExpDet *string
	}
	out, err := withTransientRetry(r.Context(), func() (recropOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return recropOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions -> question_results
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return recropOut{}, errNotFound("记录不存在")
			}
			return recropOut{}, err
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return recropOut{}, err
		}
		liveSub, err := qtx.LockSubmissionByID(r.Context(), sub.ID)
		if err != nil {
			return recropOut{}, err
		}
		if liveSub.BatchID != liveBatch.ID {
			return recropOut{}, errNotFound("答卷不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), qr.ID)
		if err != nil {
			return recropOut{}, err
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, liveSub.ID,
			"当前批次已发布成绩，请先撤回发布后再调整作答区域",
			"该答卷已发还给学生，无法调整作答区域",
		); err != nil {
			return recropOut{}, err
		}
		if liveSub.Status != "done" || live.Status == "regrading" {
			return recropOut{}, errConflict("本题正在处理中")
		}
		if derefStr(liveSub.RenderedPageSetID) != derefStr(sub.RenderedPageSetID) {
			return recropOut{}, errConflict("答卷页图已刷新，请重新加载后再框选")
		}
		if req.ExpectedUpdatedAt != nil && !updatedAtEqual(*req.ExpectedUpdatedAt, live.UpdatedAt) {
			return recropOut{}, errConflict("该题作答区域已被其他操作修改，请刷新核对后再试")
		}
		if liveSub.PageCount <= 0 || req.Page > int(liveSub.PageCount) {
			return recropOut{}, errBadRequest("目标页码超出答卷总页数")
		}
		liveRegs := parseAnswerRegions(live.AnswerRegions)
		if !live.UpdatedAt.Equal(qr.UpdatedAt) || string(mustJSON(liveRegs)) != existingSig {
			return recropOut{}, errConflict("作答区域已被其他操作更新，请刷新后重试")
		}
		nextRegs := buildNext(liveRegs)
		primary := nextRegs[0]
		pageSet := make(map[int]bool)
		nextPages := make([]int, 0, len(nextRegs))
		for _, reg := range nextRegs {
			if !pageSet[reg.Page] {
				pageSet[reg.Page] = true
				nextPages = append(nextPages, reg.Page)
			}
		}
		sort.Ints(nextPages)
		anchorY := math.Round((primary.BBox[1] + primary.BBox[3]) / 2)
		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		nextRow := live
		nextRow.Page = int32(primary.Page)
		nextRow.Pages = mustJSON(nextPages)
		nextRow.AnchorY = &anchorY
		nextRow.AnswerRegions = mustJSON(nextRegs)
		nextRow.AnswerSliceKey = &nextSliceKey
		nextRow.AiMeta = clearAIMetaPositionWarning(live.AiMeta)
		nextRow.UpdatedAt = ts
		savedRow, err := upsertQuestionResultTx(r.Context(), qtx, nextRow)
		if err != nil {
			return recropOut{}, err
		}
		if err := syncAnswerSpatialRegionsTx(r.Context(), qtx, liveSub, savedRow.ID, nextRegs, &nextSliceKey, ts); err != nil {
			return recropOut{}, err
		}
		if err := qtx.ClearSubmissionExports(r.Context(), sqlcgen.ClearSubmissionExportsParams{
			ID: liveSub.ID, UpdatedAt: nextUpdatedAt(s.now(), liveSub.UpdatedAt),
		}); err != nil {
			return recropOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return recropOut{}, err
		}
		return recropOut{
			row: savedRow, oldSlice: live.AnswerSliceKey,
			oldExp: liveSub.ExportKey, oldExpDet: liveSub.ExportDetailedKey,
		}, nil
	})
	if err != nil {
		_ = s.store.Delete(context.Background(), nextSliceKey)
		return err
	}

	bg := context.Background()
	relUndo := s.undo.InvalidateResult(qr.ID)
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	slices := append([]releasedSliceEntry(nil), relUndo.Slices...)
	if out.oldSlice != nil && *out.oldSlice != nextSliceKey {
		slices = append(slices, releasedSliceEntry{Key: *out.oldSlice, ResultID: qr.ID})
	}
	s.cleanupRetiredAssets(bg, relUndo.Figures, relUndo.Corrections, slices, []string{b.OwnerID})
	s.bridge.WriteJSON(w, http.StatusOK, toQuestionResultView(out.row))
	return nil
}

func sliceError(err error) error {
	status := pytools.StatusCode(err)
	if status == 0 {
		status = http.StatusBadGateway
	}
	return &StatusError{Status: status, Message: pytools.CropErrorMessage(err)}
}
