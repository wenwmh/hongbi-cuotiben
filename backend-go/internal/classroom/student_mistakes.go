package classroom

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func parseOptionalStringBool(raw string, present bool) (bool, bool, error) {
	if !present {
		return false, false, nil
	}
	t := strings.ToLower(strings.TrimSpace(raw))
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
	scope, err := s.historyFilter(q)
	if err != nil {
		return err
	}
	hasFav, favVal, err := parseOptionalStringBool(q.Get("favorite"), q.Has("favorite"))
	if err != nil {
		return err
	}
	hasCorr, corrVal, err := parseOptionalStringBool(q.Get("corrected"), q.Has("corrected"))
	if err != nil {
		return err
	}
	var mistakeID string
	if q.Has("mistakeId") {
		mistakeID = strings.TrimSpace(q.Get("mistakeId"))
		if mistakeID == "" || !validateSafeText(mistakeID, 1, 128) {
			return errBadRequest("数据校验失败")
		}
	}
	var qrID string
	if q.Has("questionResultId") {
		qrID = strings.TrimSpace(q.Get("questionResultId"))
		if qrID == "" || !validateSafeText(qrID, 1, 128) {
			return errBadRequest("数据校验失败")
		}
	}
	rawQ := q.Get("q")
	if !validateSafeText(rawQ, 0, 4000) {
		return errBadRequest("数据校验失败")
	}

	filter := studentMistakeQueryFilter{
		StudentID:        actor.ID,
		HasFavorite:      hasFav,
		Favorite:         favVal,
		HasCorrected:     hasCorr,
		Corrected:        corrVal,
		MistakeID:        mistakeID,
		QuestionResultID: qrID,
	}

	cleanedQ := papers.NormalizeLatexForSearch(rawQ, nil)
	if strings.TrimSpace(cleanedQ) != "" {
		orderedIDs, metaMap, kErr := s.keywordSearchStudentMistakes(
			r.Context(), actor.ID, hasFav, favVal, strings.TrimSpace(rawQ), cleanedQ,
		)
		if kErr != nil {
			return kErr
		}
		if len(orderedIDs) == 0 {
			if r.Method != http.MethodHead {
				s.bridge.WriteJSON(w, http.StatusOK, []StudentMistakeView{})
			}
			return nil
		}
		filter.HasIDs = true
		filter.IDs = orderedIDs
		views, qErr := s.queryStudentMistakes(r.Context(), filter)
		if qErr != nil {
			return qErr
		}
		byID := make(map[string]StudentMistakeView, len(views))
		for _, v := range views {
			v.MatchMeta = metaMap[v.ID]
			byID[v.ID] = v
		}
		ordered := make([]StudentMistakeView, 0, len(views))
		for _, id := range orderedIDs {
			if v, ok := byID[id]; ok {
				ordered = append(ordered, v)
			}
		}
		ordered, err = s.studentHistory(r.Context(), filter, scope, ordered)
		if err != nil {
			return err
		}
		if r.Method != http.MethodHead {
			s.bridge.WriteJSON(w, http.StatusOK, ordered)
		}
		return nil
	}

	views, err := s.queryStudentMistakes(r.Context(), filter)
	if err != nil {
		return err
	}
	views, err = s.studentHistory(r.Context(), filter, scope, views)
	if err != nil {
		return err
	}
	if r.Method != http.MethodHead {
		s.bridge.WriteJSON(w, http.StatusOK, views)
	}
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
	return s.writeStudentMistake(w, r, actor.ID, mid, http.StatusOK)
}

func (s *Service) writeStudentMistake(w http.ResponseWriter, r *http.Request, student, mid string, status int) error {
	filter := studentMistakeQueryFilter{StudentID: student, MistakeID: mid}
	views, err := s.queryStudentMistakes(r.Context(), filter)
	if err != nil {
		return err
	}
	views, err = s.studentHistory(r.Context(), filter, history.Filter{}, views)
	if err != nil {
		return err
	}
	if len(views) == 0 {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusNotFound)
			return nil
		}
		return errNotFound("记录不存在")
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(status)
		return nil
	}
	s.bridge.WriteJSON(w, status, views[0])
	return nil
}

type studentMistakePatchRequest struct {
	Favorite optBool `json:"favorite"`
	Mastered optBool `json:"mastered"`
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
	if !req.Favorite.Set && !req.Mastered.Set {
		return errBadRequest("数据校验失败")
	}

	updID, err := withTxRetry(r.Context(), func() (string, error) {
		tx, bErr := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if bErr != nil {
			return "", bErr
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		live, lErr := qtx.LockMistakeLiteByID(r.Context(), mid)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				return "", errNotFound("记录不存在")
			}
			return "", lErr
		}
		if live.OwnerID != actor.ID {
			return "", errForbidden("没有权限")
		}
		fav := live.Favorite
		if req.Favorite.Set {
			fav = req.Favorite.Value
		}
		mast := live.Mastered
		if req.Mastered.Set {
			mast = req.Mastered.Value
		}
		upd, uErr := qtx.UpsertMistakeWithVector(r.Context(), sqlcgen.UpsertMistakeWithVectorParams{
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
		if uErr != nil {
			return "", uErr
		}
		if cErr := tx.Commit(r.Context()); cErr != nil {
			return "", cErr
		}
		return upd.ID, nil
	})
	if err != nil {
		return err
	}
	return s.writeStudentMistake(w, r, actor.ID, updID, http.StatusOK)
}

func firstErr(errs ...error) error {
	for _, e := range errs {
		if e != nil {
			return e
		}
	}
	return nil
}
