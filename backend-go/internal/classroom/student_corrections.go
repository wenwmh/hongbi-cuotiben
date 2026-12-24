package classroom

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const correctionImageMaxBytes = 8 * 1024 * 1024

type studentCorrectionImageInput struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type studentCorrectionRequest struct {
	Answer *string                      `json:"answer"`
	Note   *string                      `json:"note"`
	Image  *studentCorrectionImageInput `json:"image"`
}

func detectCorrectionRasterMime(buf []byte) (string, string, bool) {
	if len(buf) >= 3 && buf[0] == 0xff && buf[1] == 0xd8 && buf[2] == 0xff {
		return "image/jpeg", "jpg", true
	}
	if len(buf) >= 8 && buf[0] == 0x89 && buf[1] == 0x50 && buf[2] == 0x4e && buf[3] == 0x47 &&
		buf[4] == 0x0d && buf[5] == 0x0a && buf[6] == 0x1a && buf[7] == 0x0a {
		return "image/png", "png", true
	}
	if len(buf) >= 12 && string(buf[:4]) == "RIFF" && string(buf[8:12]) == "WEBP" {
		return "image/webp", "webp", true
	}
	return "", "", false
}

func (s *Service) handleStudentAddCorrection(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req studentCorrectionRequest
	if err := s.bridge.DecodeStrictJSON(w, r, imageJSONBodyLimit, &req); err != nil {
		return err
	}
	ans := ""
	if req.Answer != nil {
		if !validateSafeText(*req.Answer, 0, 100000) {
			return errBadRequest("数据校验失败")
		}
		ans = strings.TrimSpace(*req.Answer)
	}
	if req.Note != nil && !validateSafeText(*req.Note, 0, 4000) {
		return errBadRequest("数据校验失败")
	}
	if ans == "" && req.Image == nil {
		return errBadRequest("请填写订正内容或上传订正图片")
	}

	pre, err := s.q.GetMistakeLiteByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if pre.OwnerID != actor.ID {
		return errForbidden("没有权限")
	}

	var imgKey, imgMime *string
	if req.Image != nil {
		if req.Image.Mime != "image/jpeg" && req.Image.Mime != "image/png" && req.Image.Mime != "image/webp" {
			return errBadRequest("数据校验失败")
		}
		cleanB64 := strings.Map(func(c rune) rune {
			if c == '\n' || c == '\r' || c == ' ' || c == '\t' {
				return -1
			}
			return c
		}, req.Image.Data)
		if len(cleanB64) < 4 || len(cleanB64) > 12_000_000 {
			return errBadRequest("数据校验失败")
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		raw, dErr := base64.StdEncoding.DecodeString(cleanB64)
		if dErr != nil {
			return errBadRequest("数据校验失败")
		}
		if len(raw) > correctionImageMaxBytes {
			return errBadRequest("订正图片不能超过 8 MB")
		}
		detMime, ext, ok := detectCorrectionRasterMime(raw)
		if !ok {
			return errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
		}
		if s.store != nil {
			k := fmt.Sprintf("mistakes/%s/corrections/%s.%s", pre.ID, uuid.NewString(), ext)
			if err := s.store.Put(r.Context(), k, raw); err != nil {
				return err
			}
			imgKey, imgMime = &k, &detMime
		}
	}

	cleanupImg := func() {
		if imgKey != nil && s.store != nil {
			_ = s.store.Delete(context.Background(), *imgKey)
		}
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		cleanupImg()
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	live, err := qtx.LockMistakeLiteByID(r.Context(), pre.ID)
	if err != nil {
		cleanupImg()
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if live.OwnerID != actor.ID {
		cleanupImg()
		return errForbidden("没有权限")
	}
	ts := s.now()
	corrs := append(parseCorrections(live.Corrections), CorrectionRecord{
		CreatedAt: formatTime(ts), Answer: ans, Note: req.Note, ImageKey: imgKey, ImageMime: imgMime,
	})
	upd, err := qtx.UpsertMistakeWithVector(r.Context(), sqlcgen.UpsertMistakeWithVectorParams{
		ID: live.ID, OwnerID: live.OwnerID, QuestionResultID: live.QuestionResultID,
		PaperQuestionID: live.PaperQuestionID, QuestionID: live.QuestionID, Title: live.Title,
		StemLatex: live.StemLatex, StudentWrongLatex: live.StudentWrongLatex, AnalysisLatex: live.AnalysisLatex,
		FigureSvg: live.FigureSvg, FigureImageKey: live.FigureImageKey, FigureMode: live.FigureMode,
		TopicIds: live.TopicIds, Favorite: live.Favorite, Mastered: live.Mastered,
		Corrections: mustJSON(corrs), SimilarItems: live.SimilarItems,
		AttemptCount: live.AttemptCount, HistoryResultIds: live.HistoryResultIds,
		NormalizedText: live.NormalizedText, Column21: "", EmbeddingSpace: live.EmbeddingSpace,
		CreatedAt: live.CreatedAt, UpdatedAt: ts, Column25: true,
	})
	if err != nil {
		cleanupImg()
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		cleanupImg()
		return err
	}

	views, err := s.enrichStudentMistakes(r.Context(), actor.ID, []sqlcgen.GetMistakeLiteByIDRow{sqlcgen.GetMistakeLiteByIDRow(upd)}, nil)
	if err != nil || len(views) == 0 {
		return firstErr(err, errNotFound("记录不存在"))
	}
	s.bridge.WriteJSON(w, http.StatusCreated, views[0])
	return nil
}

func (s *Service) handleStudentGetCorrectionImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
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
	m, err := s.q.GetMistakeLiteByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if m.OwnerID != actor.ID {
		return errForbidden("没有权限")
	}
	corrs := parseCorrections(m.Corrections)
	if idx >= len(corrs) {
		return errNotFound("记录不存在")
	}
	key := deref(corrs[idx].ImageKey)
	if key == "" {
		return errNotFound("该订正记录没有图片")
	}
	if s.store == nil {
		return errNotFound("订正图片不存在")
	}
	data, err := s.store.Get(r.Context(), key, correctionImageMaxBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("订正图片不存在")
		}
		return err
	}
	mimeType := assets.DetectServingMime(data)
	if !strings.HasPrefix(mimeType, "image/") {
		mimeType = firstNonEmpty(deref(corrs[idx].ImageMime), "image/jpeg")
	}
	return serveBinary(w, r, key, mimeType, "private, max-age=300", "", data)
}
