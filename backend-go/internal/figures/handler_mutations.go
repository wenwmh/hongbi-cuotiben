package figures

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

const mutationJSONBodyLimit int64 = 64 * 1024

type recropStemBody struct {
	Page              int         `json:"page"`
	BBox              *[4]float64 `json:"bbox"`
	CleanBackground   *bool       `json:"cleanBackground"`
	CropMode          string      `json:"cropMode"`
	ExpectedUpdatedAt string      `json:"expectedUpdatedAt"`
	PaperID           string      `json:"paperId"`
}

type recropOptionBody struct {
	Page              int         `json:"page"`
	BBox              *[4]float64 `json:"bbox"`
	CleanBackground   *bool       `json:"cleanBackground"`
	PartID            string      `json:"partId"`
	ClearStemFigure   bool        `json:"clearStemFigure"`
	ExpectedUpdatedAt string      `json:"expectedUpdatedAt"`
}

func (s *Service) handleRecropPaperQuestionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	var body recropStemBody
	if err := httpx.DecodeStrictJSON(w, r, mutationJSONBodyLimit, &body); err != nil {
		return err
	}
	return s.execRecropStemFigure(w, r, actor, chi.URLParam(r, "id"), chi.URLParam(r, "qid"), body)
}

func (s *Service) handleRecropPoolQuestionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	var body recropStemBody
	if err := httpx.DecodeStrictJSON(w, r, mutationJSONBodyLimit, &body); err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	q, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, q.OwnerID); err != nil {
		return err
	}

	var paperID, pqID string
	if strings.TrimSpace(body.PaperID) != "" {
		row, err := s.q.FindPaperQuestionByPaperAndQuestion(r.Context(), sqlcgen.FindPaperQuestionByPaperAndQuestionParams{
			PaperID:    strings.TrimSpace(body.PaperID),
			QuestionID: &q.ID,
		})
		if err != nil {
			if db.IsNotFound(err) {
				return httpx.ErrNotFound("该试卷中未找到关联题目")
			}
			return err
		}
		paperID, pqID = row.PaperID, row.ID
	} else {
		row, err := s.q.FindPrimaryPaperQuestionForPoolQuestion(r.Context(), sqlcgen.FindPrimaryPaperQuestionForPoolQuestionParams{
			QuestionID: &q.ID,
			OwnerID:    q.OwnerID,
		})
		if err != nil {
			if db.IsNotFound(err) {
				return httpx.ErrNotFound("该题目尚未关联已完成试卷，无法从原卷重裁")
			}
			return err
		}
		paperID, pqID = row.PaperID, row.ID
	}

	return s.execRecropStemFigure(w, r, actor, paperID, pqID, body)
}

func (s *Service) execRecropStemFigure(
	w http.ResponseWriter,
	r *http.Request,
	actor httpx.Actor,
	paperID, pqID string,
	body recropStemBody,
) error {
	if body.Page < 1 || body.Page > 200 {
		return httpx.ErrBadRequest("目标页码无效")
	}
	if err := validateBBox(body.BBox); err != nil {
		return err
	}
	if ok, retry := s.cropLimiter.Take(actor.ID); !ok {
		return httpx.ErrTooManyRequests("重裁请求过于频繁，请稍后重试", retry)
	}

	paper, err := s.q.GetPaperByID(r.Context(), paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	if paper.Status != "done" {
		return httpx.ErrConflict("试卷尚未完成")
	}
	if paper.PageCount <= 0 || int32(body.Page) > paper.PageCount {
		return httpx.ErrBadRequest("目标页码超出试卷总页数")
	}

	existingPQ, err := s.q.GetPaperQuestionByID(r.Context(), pqID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("题目不存在")
		}
		return err
	}
	if existingPQ.PaperID != paper.ID {
		return httpx.ErrNotFound("题目不存在")
	}

	pageRes, err := s.loadOrRenderPaperPage(r.Context(), paper, body.Page, "full")
	if err != nil {
		return err
	}

	cleanBg := true
	if body.CleanBackground != nil {
		cleanBg = *body.CleanBackground
	}
	cropMode := strings.TrimSpace(body.CropMode)
	if cropMode == "" {
		cropMode = "raw_manual"
	}
	if cropMode != "default" && cropMode != "raw_manual" && cropMode != "option" {
		return httpx.ErrBadRequest("不支持的裁图模式")
	}

	cropped, err := s.cropFigureZeroCopy(r.Context(), pageRes, *body.BBox, cropMode, cleanBg)
	if err != nil {
		return err
	}

	var nextKey string
	if qid := derefTrim(existingPQ.QuestionID); qid != "" {
		nextKey = fmt.Sprintf("questions/%s/figures/recrop-%s.jpg", qid, uuid.NewString())
	} else {
		nextKey = fmt.Sprintf("papers/%s/figures/recrop-%s-%s.jpg", paper.ID, existingPQ.ID, uuid.NewString())
	}
	if err := s.store.Put(r.Context(), nextKey, cropped); err != nil {
		return err
	}

	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeRecropStem,
		Actor:             actor,
		PaperID:           paper.ID,
		PaperQuestionID:   existingPQ.ID,
		ExpectedUpdatedAt: body.ExpectedUpdatedAt,
		PageNum:           body.Page,
		PageWidthPx:       pageRes.Width,
		PageHeightPx:      pageRes.Height,
		BBox:              *body.BBox,
		CropMode:          cropMode,
		CroppedBytes:      cropped,
		NextKey:           nextKey,
	})
	if err != nil {
		_ = s.store.Delete(context.Background(), nextKey)
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(r.Context(), txRes.RetiredKeys)
	}
	httpx.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}

func (s *Service) handleRecropOptionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	optKey, err := validateOptionKeyParam(chi.URLParam(r, "optionKey"))
	if err != nil {
		return err
	}
	var body recropOptionBody
	if err := httpx.DecodeStrictJSON(w, r, mutationJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.Page < 1 || body.Page > 200 {
		return httpx.ErrBadRequest("目标页码无效")
	}
	if err := validateBBox(body.BBox); err != nil {
		return err
	}
	if ok, retry := s.cropLimiter.Take(actor.ID); !ok {
		return httpx.ErrTooManyRequests("重裁请求过于频繁，请稍后重试", retry)
	}

	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "paperId"))
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	if paper.Status != "done" {
		return httpx.ErrConflict("试卷尚未完成")
	}
	if paper.PageCount <= 0 || int32(body.Page) > paper.PageCount {
		return httpx.ErrBadRequest("目标页码超出试卷总页数")
	}

	existingPQ, err := s.q.GetPaperQuestionByID(r.Context(), chi.URLParam(r, "qid"))
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("题目不存在")
		}
		return err
	}
	if existingPQ.PaperID != paper.ID {
		return httpx.ErrNotFound("题目不存在")
	}

	partID := strings.TrimSpace(body.PartID)
	if partID != "" {
		foundPart := false
		for _, pt := range parseParts(existingPQ.Parts) {
			if pt.ID == partID {
				foundPart = true
				if pt.Kind != "choice" {
					return httpx.ErrBadRequest("仅选择题小问支持分选项独立配图")
				}
				break
			}
		}
		if !foundPart {
			return httpx.ErrNotFound("指定小问不存在")
		}
	} else if existingPQ.Kind != "choice" {
		return httpx.ErrBadRequest("仅选择题支持分选项独立配图")
	}

	pageRes, err := s.loadOrRenderPaperPage(r.Context(), paper, body.Page, "full")
	if err != nil {
		return err
	}

	cleanBg := true
	if body.CleanBackground != nil {
		cleanBg = *body.CleanBackground
	}
	cropped, err := s.cropFigureZeroCopy(r.Context(), pageRes, *body.BBox, "option", cleanBg)
	if err != nil {
		return err
	}

	safeOpt := safeAlnumOption(optKey)
	var nextKey string
	if qid := derefTrim(existingPQ.QuestionID); qid != "" {
		nextKey = fmt.Sprintf("questions/%s/figures/opt-%s-%s.jpg", qid, safeOpt, uuid.NewString())
	} else {
		nextKey = fmt.Sprintf("papers/%s/questions/%s/figures/opt-%s-%s.jpg", paper.ID, existingPQ.ID, safeOpt, uuid.NewString())
	}
	if err := s.store.Put(r.Context(), nextKey, cropped); err != nil {
		return err
	}

	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeRecropOption,
		Actor:             actor,
		PaperID:           paper.ID,
		PaperQuestionID:   existingPQ.ID,
		ExpectedUpdatedAt: body.ExpectedUpdatedAt,
		PageNum:           body.Page,
		PageWidthPx:       pageRes.Width,
		PageHeightPx:      pageRes.Height,
		BBox:              *body.BBox,
		CropMode:          "option",
		CroppedBytes:      cropped,
		NextKey:           nextKey,
		OptionKey:         optKey,
		PartID:            partID,
		ClearStemFigure:   body.ClearStemFigure,
	})
	if err != nil {
		_ = s.store.Delete(context.Background(), nextKey)
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(r.Context(), txRes.RetiredKeys)
	}
	httpx.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}

func (s *Service) handleDeleteOptionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	optKey, err := validateOptionKeyParam(chi.URLParam(r, "optionKey"))
	if err != nil {
		return err
	}
	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeClearOption,
		Actor:             actor,
		PaperID:           chi.URLParam(r, "paperId"),
		PaperQuestionID:   chi.URLParam(r, "qid"),
		ExpectedUpdatedAt: strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt")),
		OptionKey:         optKey,
		PartID:            strings.TrimSpace(r.URL.Query().Get("partId")),
	})
	if err != nil {
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(r.Context(), txRes.RetiredKeys)
	}
	httpx.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}

func (s *Service) handleDeletePaperQuestionStemFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeClearStem,
		Actor:             actor,
		PaperID:           chi.URLParam(r, "paperId"),
		PaperQuestionID:   chi.URLParam(r, "qid"),
		ExpectedUpdatedAt: strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt")),
	})
	if err != nil {
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(r.Context(), txRes.RetiredKeys)
	}
	httpx.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}
