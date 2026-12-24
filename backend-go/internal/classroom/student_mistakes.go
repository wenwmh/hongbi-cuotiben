package classroom

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func parseOptionalStringBool(raw string) (bool, bool, error) {
	t := strings.ToLower(strings.TrimSpace(raw))
	if t == "" {
		return false, false, nil
	}
	switch t {
	case "true", "1", "yes", "on":
		return true, true, nil
	case "false", "0", "no", "off":
		return true, false, nil
	default:
		return false, false, errBadRequest("数据校验失败")
	}
}

func (s *Service) handleStudentListMistakes(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	hasFav, favVal, err := parseOptionalStringBool(q.Get("favorite"))
	if err != nil {
		return err
	}
	hasCorr, corrVal, err := parseOptionalStringBool(q.Get("corrected"))
	if err != nil {
		return err
	}
	mistakeID := strings.TrimSpace(q.Get("mistakeId"))
	if mistakeID != "" && len(mistakeID) > 128 {
		return errBadRequest("数据校验失败")
	}
	qrID := strings.TrimSpace(q.Get("questionResultId"))
	if qrID != "" && len(qrID) > 128 {
		return errBadRequest("数据校验失败")
	}
	rawQ := q.Get("q")
	if !validateSafeText(rawQ, 0, 4000) {
		return errBadRequest("数据校验失败")
	}

	cleanedQ := papers.NormalizeLatexForSearch(rawQ, nil)
	var rows []sqlcgen.GetMistakeLiteByIDRow
	var metaMap map[string]*MistakeMatchMeta

	if strings.TrimSpace(cleanedQ) != "" {
		rows, metaMap, err = s.keywordSearchStudentMistakes(r.Context(), actor.ID, hasFav, favVal, strings.TrimSpace(rawQ), cleanedQ)
		if err != nil {
			return err
		}
	} else if mistakeID != "" {
		m, gErr := s.q.GetMistakeLiteByID(r.Context(), mistakeID)
		if gErr != nil && !db.IsNotFound(gErr) {
			return gErr
		}
		if gErr == nil && m.OwnerID == actor.ID {
			rows = []sqlcgen.GetMistakeLiteByIDRow{m}
		}
	} else {
		list, lErr := s.q.ListMistakesLiteByOwner(r.Context(), actor.ID)
		if lErr != nil {
			return lErr
		}
		rows = make([]sqlcgen.GetMistakeLiteByIDRow, len(list))
		for i, m := range list {
			rows[i] = sqlcgen.GetMistakeLiteByIDRow(m)
		}
	}

	var filtered []sqlcgen.GetMistakeLiteByIDRow
	for _, m := range rows {
		if hasFav && m.Favorite != favVal {
			continue
		}
		if hasCorr && (len(parseCorrections(m.Corrections)) > 0) != corrVal {
			continue
		}
		if mistakeID != "" && m.ID != mistakeID {
			continue
		}
		if qrID != "" && deref(m.QuestionResultID) != qrID && !containsStr(parseStringSlice(m.HistoryResultIds), qrID) {
			continue
		}
		filtered = append(filtered, m)
	}

	views, err := s.enrichStudentMistakes(r.Context(), actor.ID, filtered, metaMap)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, views)
	return nil
}

func (s *Service) handleStudentGetMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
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
	views, err := s.enrichStudentMistakes(r.Context(), actor.ID, []sqlcgen.GetMistakeLiteByIDRow{m}, nil)
	if err != nil || len(views) == 0 {
		return firstErr(err, errNotFound("记录不存在"))
	}
	s.bridge.WriteJSON(w, http.StatusOK, views[0])
	return nil
}

type studentMistakePatchRequest struct {
	Favorite *bool `json:"favorite"`
	Mastered *bool `json:"mastered"`
}

func (s *Service) handleStudentPatchMistake(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req studentMistakePatchRequest
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	if req.Favorite == nil && req.Mastered == nil {
		return errBadRequest("数据校验失败")
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	live, err := qtx.LockMistakeLiteByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if live.OwnerID != actor.ID {
		return errForbidden("没有权限")
	}
	fav := live.Favorite
	if req.Favorite != nil {
		fav = *req.Favorite
	}
	mast := live.Mastered
	if req.Mastered != nil {
		mast = *req.Mastered
	}
	upd, err := qtx.UpsertMistakeWithVector(r.Context(), sqlcgen.UpsertMistakeWithVectorParams{
		ID: live.ID, OwnerID: live.OwnerID, QuestionResultID: live.QuestionResultID,
		PaperQuestionID: live.PaperQuestionID, QuestionID: live.QuestionID, Title: live.Title,
		StemLatex: live.StemLatex, StudentWrongLatex: live.StudentWrongLatex, AnalysisLatex: live.AnalysisLatex,
		FigureSvg: live.FigureSvg, FigureImageKey: live.FigureImageKey, FigureMode: live.FigureMode,
		TopicIds: live.TopicIds, Favorite: fav, Mastered: mast,
		Corrections: live.Corrections, SimilarItems: live.SimilarItems,
		AttemptCount: live.AttemptCount, HistoryResultIds: live.HistoryResultIds,
		NormalizedText: live.NormalizedText, Column21: "", EmbeddingSpace: live.EmbeddingSpace,
		CreatedAt: live.CreatedAt, UpdatedAt: s.now(), Column25: true,
	})
	if err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	views, err := s.enrichStudentMistakes(r.Context(), actor.ID, []sqlcgen.GetMistakeLiteByIDRow{sqlcgen.GetMistakeLiteByIDRow(upd)}, nil)
	if err != nil || len(views) == 0 {
		return firstErr(err, errNotFound("记录不存在"))
	}
	s.bridge.WriteJSON(w, http.StatusOK, views[0])
	return nil
}

func firstErr(errs ...error) error {
	for _, e := range errs {
		if e != nil {
			return e
		}
	}
	return nil
}
