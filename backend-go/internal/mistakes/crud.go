package mistakes

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

type inlineFigureInput struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type mistakeMutationRequest struct {
	Title             *string            `json:"title"`
	StemLatex         *string            `json:"stemLatex"`
	StudentWrongLatex *string            `json:"studentWrongLatex"`
	AnalysisLatex     *string            `json:"analysisLatex"`
	FigureSvg         json.RawMessage    `json:"figureSvg"`
	FigureMode        *string            `json:"figureMode"`
	TopicIDs          *[]string          `json:"topicIds"`
	Favorite          *bool              `json:"favorite"`
	Mastered          *bool              `json:"mastered"`
	PaperQuestionID   json.RawMessage    `json:"paperQuestionId"`
	FigureImage       *inlineFigureInput `json:"figureImage"`
}

type bulkMistakesRequest struct {
	IDs     []string `json:"ids"`
	Action  string   `json:"action"`
	TopicID *string  `json:"topicId"`
}

func (s *Service) handleGetMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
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
	views, err := s.attachSources(r.Context(), []mistakeRow{mistakeRow(row)}, nil)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, views[0])
	return nil
}

func (s *Service) handleCreateMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req mistakeMutationRequest
	if err := s.bridge.DecodeStrictJSON(w, r, imageJSONBodyLimit, &req); err != nil {
		return err
	}
	if req.Title == nil || strings.TrimSpace(*req.Title) == "" || len([]rune(strings.TrimSpace(*req.Title))) > 200 || strings.ContainsRune(*req.Title, 0) {
		return errBadRequest("数据校验失败")
	}
	if req.StemLatex == nil || strings.ContainsRune(*req.StemLatex, 0) {
		return errBadRequest("数据校验失败")
	}
	var uploadedKey string
	if req.FigureImage != nil {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		raw, _, ext, err := decodeMistakeImage(req.FigureImage.Data, 6*1024*1024)
		if err != nil {
			return err
		}
		if s.store != nil {
			uploadedKey = fmt.Sprintf("mistakes/manual/photo-%s.%s", uuid.NewString(), ext)
			if err := s.store.Put(r.Context(), uploadedKey, raw); err != nil {
				return err
			}
		}
	}
	saved, err := s.editMistakeTx(r.Context(), actor, "", req, uploadedKey)
	if err != nil {
		if uploadedKey != "" && s.store != nil {
			_ = s.store.Delete(context.Background(), uploadedKey)
		}
		return err
	}
	if uploadedKey != "" && derefStr(saved.FigureImageKey) != uploadedKey && s.store != nil {
		_ = s.store.Delete(context.Background(), uploadedKey)
	}
	views, err := s.attachSources(r.Context(), []mistakeRow{saved}, nil)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, views[0])
	return nil
}

func (s *Service) handlePatchMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req mistakeMutationRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 4<<20, &req); err != nil {
		return err
	}
	if req.FigureImage != nil {
		return errBadRequest("数据校验失败")
	}
	saved, err := s.editMistakeTx(r.Context(), actor, mid, req, "")
	if err != nil {
		return err
	}
	views, err := s.attachSources(r.Context(), []mistakeRow{saved}, nil)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, views[0])
	return nil
}

func (s *Service) editMistakeTx(ctx context.Context, actor Actor, mid string, req mistakeMutationRequest, uploadedFigKey string) (mistakeRow, error) {
	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if t == "" || len([]rune(t)) > 200 || strings.ContainsRune(t, 0) {
			return mistakeRow{}, errBadRequest("数据校验失败")
		}
	}
	if req.StemLatex != nil && strings.ContainsRune(*req.StemLatex, 0) {
		return mistakeRow{}, errBadRequest("不允许包含 NUL 字符")
	}
	if req.StudentWrongLatex != nil && strings.ContainsRune(*req.StudentWrongLatex, 0) {
		return mistakeRow{}, errBadRequest("不允许包含 NUL 字符")
	}
	if req.AnalysisLatex != nil && strings.ContainsRune(*req.AnalysisLatex, 0) {
		return mistakeRow{}, errBadRequest("不允许包含 NUL 字符")
	}
	if req.FigureMode != nil && *req.FigureMode != "auto" && *req.FigureMode != "image" && *req.FigureMode != "svg" {
		return mistakeRow{}, errBadRequest("数据校验失败")
	}
	if req.TopicIDs != nil {
		if len(*req.TopicIDs) > 200 {
			return mistakeRow{}, errBadRequest("数据校验失败")
		}
		for _, tid := range *req.TopicIDs {
			if !validIDRe.MatchString(tid) {
				return mistakeRow{}, errBadRequest("数据校验失败")
			}
		}
	}
	setSvg, valSvg, err := parseOptNullString(req.FigureSvg)
	if err != nil {
		return mistakeRow{}, err
	}
	setPQ, valPQ, err := parseOptNullString(req.PaperQuestionID)
	if err != nil {
		return mistakeRow{}, err
	}
	if setPQ && valPQ != nil && !validIDRe.MatchString(*valPQ) {
		return mistakeRow{}, errBadRequest("数据校验失败")
	}

	preOwnerID := actor.ID
	if mid != "" {
		if ex, err := s.q.GetMistakeByID(ctx, mid); err == nil {
			preOwnerID = ex.OwnerID
		}
	}
	autoEmbed := s.autoLocalEmbedEnabled(ctx, preOwnerID)

	return withTransientRetry(ctx, func() (mistakeRow, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return mistakeRow{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		// Strict global 12-table lock order: lock paper_items (table #10, FOR KEY SHARE)
		// BEFORE locking mistakes (table #12, FOR UPDATE) to prevent implicit FK deadlock cycles.
		var origPQ *sqlcgen.LockPaperQuestionKeyShareByIDRow
		if setPQ && valPQ != nil {
			pq, err := qtx.LockPaperQuestionKeyShareByID(ctx, *valPQ)
			if err != nil {
				if db.IsNotFound(err) {
					return mistakeRow{}, errNotFound("记录不存在")
				}
				return mistakeRow{}, err
			}
			origPQ = &pq
		}

		var old *sqlcgen.LockMistakeByIDRow
		ownerID := actor.ID
		if mid != "" {
			o, err := qtx.LockMistakeByID(ctx, mid)
			if err != nil {
				if db.IsNotFound(err) {
					return mistakeRow{}, errNotFound("记录不存在")
				}
				return mistakeRow{}, err
			}
			old = &o
			ownerID = o.OwnerID
		}
		if err := checkOwner(actor, ownerID); err != nil {
			return mistakeRow{}, err
		}
		if origPQ != nil && origPQ.OwnerID != ownerID {
			return mistakeRow{}, errForbidden("没有权限")
		}
		if req.TopicIDs != nil {
			for _, tid := range *req.TopicIDs {
				t, err := qtx.GetTopicByID(ctx, tid)
				if err != nil {
					if db.IsNotFound(err) {
						return mistakeRow{}, errNotFound("记录不存在")
					}
					return mistakeRow{}, err
				}
				if t.OwnerID != ownerID {
					return mistakeRow{}, errForbidden("没有权限")
				}
			}
		}

		at := s.now()
		idVal := mid
		if idVal == "" {
			idVal = uuid.NewString()
		}
		var qrID, pqID, qID *string
		var title, stem, wrong, ana, figMode string
		var figSvg, figImg *string
		topicIDs := []string{}
		var fav, mast bool
		corrs := json.RawMessage("[]")
		simItems := json.RawMessage("[]")
		attemptCnt := int32(1)
		histResIDs := json.RawMessage("[]")
		createdAt := at
		prevNorm := ""

		if old != nil {
			qrID, pqID, qID = old.QuestionResultID, old.PaperQuestionID, old.QuestionID
			title, stem, wrong, ana, figMode = old.Title, old.StemLatex, old.StudentWrongLatex, old.AnalysisLatex, old.FigureMode
			figSvg, figImg = old.FigureSvg, old.FigureImageKey
			topicIDs = parseStringsJSON(old.TopicIds)
			fav, mast = old.Favorite, old.Mastered
			corrs, simItems = old.Corrections, old.SimilarItems
			attemptCnt, histResIDs = old.AttemptCount, old.HistoryResultIds
			createdAt, prevNorm = old.CreatedAt, old.NormalizedText
		} else {
			figMode = "auto"
		}

		if req.Title != nil {
			title = strings.TrimSpace(*req.Title)
		}
		if req.StemLatex != nil {
			stem = *req.StemLatex
		}
		if req.StudentWrongLatex != nil {
			wrong = *req.StudentWrongLatex
		}
		if req.AnalysisLatex != nil {
			ana = *req.AnalysisLatex
		}
		if setPQ {
			pqID = valPQ
			if origPQ != nil {
				if old != nil && old.ResultQuestionID != nil && *old.ResultQuestionID != "" && *old.ResultQuestionID != origPQ.QuestionID {
					return mistakeRow{}, errConflict("该错题已关联历史考试母题，不可跨母题改绑")
				}
				boundQID := origPQ.QuestionID
				qID = &boundQID
			} else if old == nil || old.QuestionResultID == nil || old.ResultQuestionID == nil || *old.ResultQuestionID == "" {
				qID = nil
			} else {
				histQID := *old.ResultQuestionID
				qID = &histQID
			}
		}
		if origPQ != nil {
			stem = origPQ.StemLatex
			if req.AnalysisLatex == nil {
				if isUnverifiedAIQuestion(origPQ.PoolStatus, origPQ.AnswerSource) || hasUnresolvedAnalysisWarning(origPQ.AnalysisLatex, origPQ.Parts) {
					ana = ""
				} else {
					ana = origPQ.AnalysisLatex
				}
			}
			figSvg = origPQ.FigureSvg
			if origPQ.FigureImageKey != nil {
				figImg = origPQ.FigureImageKey
			} else if uploadedFigKey != "" {
				k := uploadedFigKey
				figImg = &k
			}
			if req.FigureMode == nil {
				figMode = origPQ.FigureMode
			}
		} else {
			if setSvg {
				figSvg = papers.SanitizeSVG(valSvg)
			}
			if uploadedFigKey != "" {
				k := uploadedFigKey
				figImg = &k
			}
		}
		if req.FigureMode != nil {
			figMode = *req.FigureMode
		}
		if req.TopicIDs != nil {
			topicIDs = *req.TopicIDs
		}
		if req.Favorite != nil {
			fav = *req.Favorite
		}
		if req.Mastered != nil {
			mast = *req.Mastered
		}

		normText := prevNorm
		if old == nil || req.StemLatex != nil || setPQ {
			var kp []string
			if origPQ != nil {
				kp = parseStringsJSON(origPQ.KnowledgePoints)
			}
			normText = papers.NormalizeLatexForSearch(stem, kp)
		}
		textUnchanged := old != nil && old.NormalizedText == normText
		embVec, embSpace := "", ""
		if !textUnchanged && autoEmbed && ownerID == preOwnerID {
			embVec = papers.LocalTextEmbeddingVectorLiteral(normText)
			embSpace = papers.LocalEmbeddingSpace
		}

		up, err := qtx.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
			ID: idVal, OwnerID: ownerID, QuestionResultID: qrID, PaperQuestionID: pqID, QuestionID: qID,
			Title: title, StemLatex: stem, StudentWrongLatex: wrong, AnalysisLatex: ana,
			FigureSvg: figSvg, FigureImageKey: figImg, FigureMode: figMode, TopicIds: mustJSON(topicIDs),
			Favorite: fav, Mastered: mast, Corrections: corrs, SimilarItems: simItems,
			AttemptCount: attemptCnt, HistoryResultIds: histResIDs, NormalizedText: normText,
			Column21: embVec, EmbeddingSpace: embSpace, CreatedAt: createdAt, UpdatedAt: at, Column25: textUnchanged,
		})
		if err != nil {
			return mistakeRow{}, err
		}
		if !textUnchanged {
			if _, err := s.river.InsertTx(ctx, tx, queue.IndexVectorsArgs{MistakeIDs: []string{idVal}, OwnerID: ownerID}, nil); err != nil {
				return mistakeRow{}, err
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return mistakeRow{}, err
		}
		return mistakeRow(up), nil
	})
}
