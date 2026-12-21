package mistakes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const correctionImageMaxBytes = 8 * 1024 * 1024

type addCorrectionRequest struct {
	Answer    string  `json:"answer"`
	Note      *string `json:"note"`
	ImageData *string `json:"imageData"`
	ImageMime *string `json:"imageMime"`
}

func (s *Service) handleAddCorrection(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req addCorrectionRequest
	if err := s.bridge.DecodeStrictJSON(w, r, imageJSONBodyLimit, &req); err != nil {
		return err
	}
	if strings.ContainsRune(req.Answer, 0) || (req.Note != nil && strings.ContainsRune(*req.Note, 0)) {
		return errBadRequest("不允许包含 NUL 字符")
	}
	hasImgData := req.ImageData != nil && strings.TrimSpace(*req.ImageData) != ""
	hasImgMime := req.ImageMime != nil && strings.TrimSpace(*req.ImageMime) != ""
	if hasImgData != hasImgMime {
		return errBadRequest("上传订正图片时必须同时提供图片数据与类型")
	}
	if strings.TrimSpace(req.Answer) == "" && !hasImgData {
		return errBadRequest("请填写订正内容或上传订正图片")
	}

	pre, err := s.q.GetMistakeByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, pre.OwnerID); err != nil {
		return err
	}

	var imageKey, imageMime *string
	if hasImgData {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		raw, detMime, ext, err := decodeMistakeImage(*req.ImageData, correctionImageMaxBytes)
		if err != nil {
			return err
		}
		if s.store != nil {
			k := fmt.Sprintf("mistakes/%s/corrections/%s.%s", pre.ID, uuid.NewString(), ext)
			if err := s.store.Put(r.Context(), k, raw); err != nil {
				return err
			}
			imageKey = &k
			imageMime = &detMime
		}
	}

	entry, err := withTransientRetry(r.Context(), func() (CorrectionEntry, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return CorrectionEntry{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		live, err := qtx.LockMistakeByID(r.Context(), pre.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return CorrectionEntry{}, errNotFound("记录不存在")
			}
			return CorrectionEntry{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return CorrectionEntry{}, err
		}

		at := s.now()
		e := CorrectionEntry{
			CreatedAt: formatTime(at),
			Answer:    strings.TrimSpace(req.Answer),
			Note:      req.Note,
			ImageKey:  imageKey,
			ImageMime: imageMime,
		}
		corrs := append(parseCorrectionsJSON(live.Corrections), e)
		if _, err := qtx.UpsertMistake(r.Context(), sqlcgen.UpsertMistakeParams{
			ID: live.ID, OwnerID: live.OwnerID, QuestionResultID: live.QuestionResultID,
			PaperQuestionID: live.PaperQuestionID, QuestionID: live.QuestionID, Title: live.Title,
			StemLatex: live.StemLatex, StudentWrongLatex: live.StudentWrongLatex, AnalysisLatex: live.AnalysisLatex,
			FigureSvg: live.FigureSvg, FigureImageKey: live.FigureImageKey, FigureMode: live.FigureMode,
			TopicIds: live.TopicIds, Favorite: live.Favorite, Mastered: live.Mastered,
			Corrections: mustJSON(corrs), SimilarItems: live.SimilarItems,
			AttemptCount: live.AttemptCount, HistoryResultIds: live.HistoryResultIds,
			NormalizedText: live.NormalizedText, Column21: "", EmbeddingSpace: live.EmbeddingSpace,
			CreatedAt: live.CreatedAt, UpdatedAt: at, Column25: true,
		}); err != nil {
			return CorrectionEntry{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return CorrectionEntry{}, err
		}
		return e, nil
	})
	if err != nil {
		if imageKey != nil && s.store != nil {
			_ = s.store.Delete(context.Background(), *imageKey)
		}
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, entry)
	return nil
}

func (s *Service) handleGetCorrectionImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	idx, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || idx < 0 {
		return errBadRequest("数据校验失败")
	}
	row, err := s.q.GetMistakeByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, row.OwnerID); err != nil {
		return err
	}
	corrs := parseCorrectionsJSON(row.Corrections)
	if idx >= len(corrs) {
		return errNotFound("记录不存在")
	}
	imgKey := derefStr(corrs[idx].ImageKey)
	if imgKey == "" {
		return errNotFound("该订正记录没有图片")
	}
	if s.store == nil {
		return errNotFound("订正图片不存在")
	}
	data, err := s.store.Get(r.Context(), imgKey, correctionImageMaxBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("订正图片不存在")
		}
		return err
	}
	mimeType := assets.DetectServingMime(data)
	if mimeType == "application/octet-stream" && corrs[idx].ImageMime != nil {
		switch *corrs[idx].ImageMime {
		case "image/jpeg", "image/png", "image/webp":
			mimeType = *corrs[idx].ImageMime
		}
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	_, _ = w.Write(data)
	return nil
}
