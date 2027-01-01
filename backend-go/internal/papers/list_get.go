package papers

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

func parseSourceKindQuery(r *http.Request) (string, error) {
	sk := strings.TrimSpace(r.URL.Query().Get("sourceKind"))
	switch sk {
	case "", "library", "draft", "all":
		return sk, nil
	default:
		return "", errBadRequest("数据校验失败")
	}
}

func (s *Service) readPaper(ctx context.Context, actor Actor, id string) (sqlcgen.Paper, error) {
	p, err := s.q.GetPaperByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Paper{}, errNotFound("记录不存在")
		}
		return sqlcgen.Paper{}, err
	}
	if err := checkOwner(actor, p.OwnerID); err != nil {
		return sqlcgen.Paper{}, err
	}
	return p, nil
}

func (s *Service) handleListSummaries(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sk, err := parseSourceKindQuery(r)
	if err != nil {
		return err
	}
	ownerFilter := actor.ID
	if actor.Role == "admin" {
		ownerFilter = ""
	}
	rows, err := s.q.ListPaperSummaries(r.Context(), sqlcgen.ListPaperSummariesParams{
		Column1: ownerFilter,
		Column2: sk,
	})
	if err != nil {
		return err
	}
	paperIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		paperIDs = append(paperIDs, row.ID)
	}
	statsByPaper := s.loadPaperItemStats(r.Context(), paperIDs)
	out := make([]PaperListSummary, 0, len(rows))
	for _, row := range rows {
		st := statsByPaper[row.ID]
		out = append(out, PaperListSummary{
			ID:                 row.ID,
			OwnerID:            row.OwnerID,
			Title:              row.Title,
			Subject:            row.Subject,
			SourceKind:         row.SourceKind,
			Status:             row.Status,
			PageCount:          row.PageCount,
			ProgressText:       row.ProgressText,
			Error:              row.Error,
			SourceFileCount:    row.SourceFileCount,
			AnswerFileCount:    row.AnswerFileCount,
			AllSourceFilesWord: row.AllSourceFilesWord,
			QuestionCount:      st.count,
			TotalScore:         st.totalScore,
			CreatedAt:          formatTime(row.CreatedAt),
			UpdatedAt:          formatTime(row.UpdatedAt),
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleListPapers(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sk, err := parseSourceKindQuery(r)
	if err != nil {
		return err
	}
	ownerFilter := actor.ID
	if actor.Role == "admin" {
		ownerFilter = ""
	}
	rows, err := s.q.ListPapers(r.Context(), sqlcgen.ListPapersParams{
		Column1: ownerFilter,
		Column2: sk,
	})
	if err != nil {
		return err
	}
	paperIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		paperIDs = append(paperIDs, row.ID)
	}
	statsByPaper := s.loadPaperItemStats(r.Context(), paperIDs)
	out := make([]PaperView, 0, len(rows))
	for _, row := range rows {
		pv := toPaperView(row)
		if st, ok := statsByPaper[row.ID]; ok {
			pv.QuestionCount = st.count
			pv.TotalScore = st.totalScore
		}
		out = append(out, pv)
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleGetPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	p, err := s.readPaper(r.Context(), actor, paperID)
	if err != nil {
		return err
	}
	qs, err := s.q.ListPaperQuestionsByPaperID(r.Context(), p.ID)
	if err != nil {
		return err
	}
	sourcePages := s.loadPaperItemSourcePages(r.Context(), p.ID)
	poolStatuses := s.loadPaperItemPoolStatuses(r.Context(), p.ID)
	var totalScore float64
	views := make([]PaperQuestionView, 0, len(qs))
	for _, q := range qs {
		totalScore += q.MaxScore
		qv := pqRowToView(
			q.ID, q.PaperID, q.OwnerID, q.QuestionID, q.OrderIndex, q.No, q.Kind, q.MaxScore,
			q.PartScoresOverride, q.StemLatex, q.OptionsJson, q.StructuredOptions, q.OptionLayout, q.Parts,
			q.AnswerLatex, q.AnalysisLatex, q.AnswerSource, q.FigureKind, q.DiagramSpec,
			q.FigureSvg, q.FigureTikz, q.FigureCaption, q.FigureImageKey, q.FigureMode,
			q.KnowledgePoints, q.Rubric, q.NormalizedText, q.HasEmbedding, q.EmbeddingSpace,
			q.CreatedAt, q.UpdatedAt,
		)
		if pg, ok := sourcePages[q.ID]; ok {
			qv.SourcePage = &pg
		}
		if st, ok := poolStatuses[q.ID]; ok {
			qv.PoolStatus = st
		}
		views = append(views, qv)
	}
	qCount := len(views)
	pv := toPaperView(p, renderPaperFullLatex(p.Title, qs))
	pv.QuestionCount = &qCount
	pv.TotalScore = &totalScore
	s.bridge.WriteJSON(w, http.StatusOK, PaperDetailView{
		PaperView: pv,
		Questions: views,
	})
	return nil
}

type paperItemAgg struct {
	count      *int
	totalScore *float64
}

func (s *Service) loadPaperItemStats(ctx context.Context, paperIDs []string) map[string]paperItemAgg {
	out := make(map[string]paperItemAgg, len(paperIDs))
	if len(paperIDs) == 0 || s.pool == nil {
		return out
	}
	rows, err := s.pool.Query(ctx, `SELECT paper_id, count(*)::int, coalesce(sum(max_score), 0)::float8
  FROM paper_items WHERE paper_id = ANY($1::text[]) GROUP BY paper_id`, paperIDs)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		var cnt int
		var score float64
		if err := rows.Scan(&pid, &cnt, &score); err == nil {
			c, sc := cnt, score
			out[pid] = paperItemAgg{count: &c, totalScore: &sc}
		}
	}
	return out
}

func (s *Service) loadPaperItemSourcePages(ctx context.Context, paperID string) map[string]int {
	out := make(map[string]int)
	if paperID == "" || s.pool == nil {
		return out
	}
	rows, err := s.pool.Query(ctx, `SELECT pi.id, COALESCE(pi.source_page, (
   SELECT min(dp.page_index)::int
   FROM spatial_regions sr
   JOIN document_pages dp ON dp.id = sr.document_page_id
   WHERE sr.target_id = pi.id AND dp.owner_type = 'paper'
  ))
  FROM paper_items pi
  WHERE pi.paper_id = $1`, paperID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var pg *int
		if err := rows.Scan(&id, &pg); err == nil && pg != nil && *pg >= 1 {
			out[id] = *pg
		}
	}
	return out
}

func (s *Service) loadPaperItemPoolStatuses(ctx context.Context, paperID string) map[string]string {
	out := make(map[string]string)
	if paperID == "" || s.pool == nil {
		return out
	}
	rows, err := s.pool.Query(ctx, `SELECT pi.id, q.pool_status FROM paper_items pi JOIN questions q ON q.id = pi.question_id WHERE pi.paper_id = $1`, paperID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id, st string
		if err := rows.Scan(&id, &st); err == nil && st != "" {
			out[id] = st
		}
	}
	return out
}

type patchPaperRequest struct {
	Title             *string         `json:"title"`
	Subject           *string         `json:"subject"`
	SourceKind        *string         `json:"sourceKind"`
	PromptTemplateID  json.RawMessage `json:"promptTemplateId"`
	ExpectedUpdatedAt *string         `json:"expectedUpdatedAt"`
}

func (s *Service) handlePatchPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req patchPaperRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 1<<20, &req); err != nil {
		return err
	}
	hasPrompt := len(req.PromptTemplateID) > 0
	var promptVal *string
	if hasPrompt {
		trimmed := strings.TrimSpace(string(req.PromptTemplateID))
		if trimmed != "null" {
			var sv string
			if err := json.Unmarshal(req.PromptTemplateID, &sv); err != nil || !validIDRe.MatchString(sv) {
				return errBadRequest("数据校验失败")
			}
			promptVal = &sv
		}
	}
	if req.Title == nil && req.Subject == nil && req.SourceKind == nil && !hasPrompt {
		return errBadRequest("数据校验失败")
	}
	var nextTitle string
	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if t == "" || len([]rune(t)) > 200 || strings.ContainsRune(t, 0) {
			return errBadRequest("数据校验失败")
		}
		nextTitle = t
	}
	if req.Subject != nil && (len([]rune(*req.Subject)) > 200 || strings.ContainsRune(*req.Subject, 0)) {
		return errBadRequest("数据校验失败")
	}
	if req.SourceKind != nil && *req.SourceKind != "library" && *req.SourceKind != "draft" {
		return errBadRequest("数据校验失败")
	}
	expTime, hasExp, err := parseExpectedUpdatedAt(derefStr(req.ExpectedUpdatedAt))
	if err != nil {
		return err
	}
	if _, err := s.readPaper(r.Context(), actor, paperID); err != nil {
		return err
	}

	updated, err := withLockOrderRetry(r.Context(), func() (sqlcgen.Paper, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		if hasPrompt && promptVal != nil && !prompts.IsBuiltinID(*promptVal) {
			_, err := qtx.LockPromptTemplateByID(r.Context(), *promptVal)
			if err != nil && !db.IsNotFound(err) {
				return sqlcgen.Paper{}, err
			}
		}
		live, err := qtx.LockPaperByID(r.Context(), paperID)
		if err != nil {
			if db.IsNotFound(err) {
				return sqlcgen.Paper{}, errNotFound("记录不存在")
			}
			return sqlcgen.Paper{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return sqlcgen.Paper{}, err
		}
		if hasExp && !updatedAtMatches(expTime, live.UpdatedAt) {
			return sqlcgen.Paper{}, errPrecondition("试卷已发生变化，请刷新后重试", map[string]any{"paper": toPaperView(live)})
		}
		if hasPrompt && derefStr(promptVal) != derefStr(live.PromptTemplateID) {
			if live.Status == "queued" || live.Status == "extracting" {
				return sqlcgen.Paper{}, errConflict("试卷提取进行中，暂不可切换提取模板")
			}
			if promptVal != nil {
				if err := validatePromptTemplateTx(r.Context(), qtx, live.OwnerID, *promptVal); err != nil {
					return sqlcgen.Paper{}, err
				}
			}
		}

		title := live.Title
		if req.Title != nil {
			title = nextTitle
		}
		subject := live.Subject
		if req.Subject != nil {
			subject = strings.TrimSpace(*req.Subject)
		}
		sourceKind := live.SourceKind
		if req.SourceKind != nil {
			sourceKind = *req.SourceKind
		}
		ptID := live.PromptTemplateID
		if hasPrompt {
			ptID = promptVal
		}
		uRow, err := qtx.UpdatePaperMeta(r.Context(), sqlcgen.UpdatePaperMetaParams{
			ID:               live.ID,
			Title:            title,
			Subject:          subject,
			SourceKind:       sourceKind,
			PromptTemplateID: ptID,
			UpdatedAt:        nextUpdatedAt(s.now(), live.UpdatedAt),
		})
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Paper{}, err
		}
		return uRow, nil
	})
	if err != nil {
		return err
	}
	qs, _ := s.q.ListPaperQuestionsByPaperID(r.Context(), updated.ID)
	s.bridge.WriteJSON(w, http.StatusOK, toPaperView(updated, renderPaperFullLatex(updated.Title, qs)))
	return nil
}
