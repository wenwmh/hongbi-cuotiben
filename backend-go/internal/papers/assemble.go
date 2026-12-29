package papers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type assembleItemInput struct {
	QuestionID         string             `json:"questionId"`
	No                 *string            `json:"no"`
	MaxScore           *float64           `json:"maxScore"`
	PartScoresOverride map[string]float64 `json:"partScoresOverride"`
}

type assemblePaperRequest struct {
	Title   string              `json:"title"`
	Subject string              `json:"subject"`
	Items   []assembleItemInput `json:"items"`
}

func canAssembleFigures(q sqlcgen.LockQuestionsByIDsRow) bool {
	media := exports.ExportQuestion{
		FigureKind: q.FigureKind, StemLatex: q.StemLatex, OptionLayout: q.OptionLayout,
		FigureImageKey: derefStr(q.FigureImageKey), FigureSVG: derefStr(q.FigureSvg),
		FigureTikZ: derefStr(q.FigureTikz), HasDiagramSpec: hasNonNullJSON(q.DiagramSpec),
	}
	if json.Unmarshal(q.StructuredOptions, &media.StructuredOptions) != nil || json.Unmarshal(q.Parts, &media.Parts) != nil {
		return false
	}
	media.ApplyPoolStatus(q.PoolStatus)
	return media.AssemblyVectorProblem() == ""
}

func (s *Service) handleAssemblePaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req assemblePaperRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 4<<20, &req); err != nil {
		return err
	}
	title := strings.TrimSpace(req.Title)
	if title == "" || len([]rune(title)) > 200 || strings.ContainsRune(title, 0) {
		return errBadRequest("数据校验失败")
	}
	if len([]rune(req.Subject)) > 200 || strings.ContainsRune(req.Subject, 0) {
		return errBadRequest("数据校验失败")
	}
	if len(req.Items) == 0 || len(req.Items) > 200 {
		return errBadRequest("请至少选择 1 道题目组卷（最多 200 道）")
	}
	uniqueQIDs := make([]string, 0, len(req.Items))
	for _, it := range req.Items {
		if !validIDRe.MatchString(it.QuestionID) {
			return errBadRequest("数据校验失败")
		}
		if it.No != nil {
			nt := strings.TrimSpace(*it.No)
			if len([]rune(nt)) > 64 || strings.ContainsRune(nt, 0) {
				return errBadRequest("数据校验失败")
			}
		}
		if it.MaxScore != nil {
			if err := validateScore(*it.MaxScore); err != nil {
				return err
			}
		}
		if err := validatePartScoresOverride(it.PartScoresOverride); err != nil {
			return err
		}
		uniqueQIDs = append(uniqueQIDs, it.QuestionID)
	}
	uniqueQIDs = uniqueNonEmptySorted(uniqueQIDs)

	type assembleOutcome struct {
		paper     sqlcgen.Paper
		views     []PaperQuestionView
		fullLatex string
	}
	out, err := withLockOrderRetry(r.Context(), func() (assembleOutcome, error) {
		pid := uuid.NewString()
		at := s.now()

		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return assembleOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		lockedQs, err := qtx.LockQuestionsByIDs(r.Context(), uniqueQIDs)
		if err != nil {
			return assembleOutcome{}, err
		}
		qByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(lockedQs))
		for _, q := range lockedQs {
			if q.OwnerID != actor.ID {
				return assembleOutcome{}, errForbidden("没有权限")
			}
			if q.PoolStatus == "incomplete" || !canAssembleFigures(q) {
				return assembleOutcome{}, errConflict("题目内容或矢量配图缺失，请先完成审校")
			}
			qByID[q.ID] = q
		}
		if len(qByID) != len(uniqueQIDs) {
			return assembleOutcome{}, errNotFound("记录不存在")
		}

		type resolvedSlot struct {
			q        sqlcgen.LockQuestionsByIDsRow
			no       string
			orderIdx int32
			maxScore float64
			override map[string]float64
		}
		seenNos := make(map[string]bool, len(req.Items))
		slots := make([]resolvedSlot, 0, len(req.Items))
		usageInc := make(map[string]int32, len(uniqueQIDs))

		for i, it := range req.Items {
			q := qByID[it.QuestionID]
			no := fmt.Sprintf("%d", i+1)
			if it.No != nil && strings.TrimSpace(*it.No) != "" {
				no = strings.TrimSpace(*it.No)
			}
			normNo := NormalizeQuestionNo(no)
			if seenNos[normNo] {
				return assembleOutcome{}, errBadRequest("题号「" + no + "」重复")
			}
			seenNos[normNo] = true
			maxScore, override, err := resolveCompositeSlotScores(parseQuestionParts(q.Parts), q.DefaultMaxScore, it.MaxScore, it.PartScoresOverride)
			if err != nil {
				return assembleOutcome{}, err
			}
			usageInc[q.ID]++
			slots = append(slots, resolvedSlot{q: q, no: no, orderIdx: int32(i), maxScore: maxScore, override: override})
		}

		paperRow, err := qtx.InsertPaper(r.Context(), sqlcgen.InsertPaperParams{
			ID: pid, OwnerID: actor.ID, Title: title, Subject: strings.TrimSpace(req.Subject),
			SourceFiles: json.RawMessage("[]"), AnswerFiles: json.RawMessage("[]"),
			PageCount: 0, Status: "done", ProgressText: "已从题池组卷",
			SourceKind: "library", CreatedAt: at, UpdatedAt: at,
		})
		if err != nil {
			return assembleOutcome{}, err
		}

		savedViews := make([]PaperQuestionView, 0, len(slots))
		for _, sl := range slots {
			pq, err := writeSlotTx(r.Context(), qtx, paperRow.ID, paperRow.OwnerID, sl.q, sl.no, sl.orderIdx, sl.maxScore, sl.override, sl.q.FigureImageKey, at)
			if err != nil {
				return assembleOutcome{}, err
			}
			savedViews = append(savedViews, pq)
		}
		for _, qid := range uniqueQIDs {
			q := qByID[qid]
			if err := qtx.UpdateQuestionUsageCount(r.Context(), sqlcgen.UpdateQuestionUsageCountParams{
				ID:         qid,
				UsageCount: q.UsageCount + usageInc[qid],
				UpdatedAt:  nextUpdatedAt(at, q.UpdatedAt),
			}); err != nil {
				return assembleOutcome{}, err
			}
		}
		allPQs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), paperRow.ID)
		if err != nil {
			return assembleOutcome{}, err
		}
		fullLatex := renderPaperFullLatex(paperRow.Title, allPQs)
		if err := tx.Commit(r.Context()); err != nil {
			return assembleOutcome{}, err
		}
		return assembleOutcome{paper: paperRow, views: savedViews, fullLatex: fullLatex}, nil
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, map[string]any{
		"paper":     toPaperView(out.paper, out.fullLatex),
		"questions": out.views,
	})
	return nil
}

func (s *Service) handleSortPaperQuestions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sorted, err := withLockOrderRetry(r.Context(), func() ([]sqlcgen.ListPaperQuestionsByPaperIDRow, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		livePaper, err := qtx.LockPaperByID(r.Context(), paperID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil, errNotFound("记录不存在")
			}
			return nil, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return nil, err
		}
		if livePaper.Status != "done" {
			return nil, errConflict("试卷尚未完成")
		}
		// Strict global lock order: paper_items(COLLATE "C")
		if _, err := qtx.LockPaperItemsByPaper(r.Context(), sqlcgen.LockPaperItemsByPaperParams{PaperID: livePaper.ID, Column2: ""}); err != nil {
			return nil, err
		}
		cur, err := qtx.ListPaperQuestionsByPaperID(r.Context(), livePaper.ID)
		if err != nil {
			return nil, err
		}
		ordered := append([]sqlcgen.ListPaperQuestionsByPaperIDRow(nil), cur...)
		sort.SliceStable(ordered, func(i, j int) bool {
			return ComparePaperQuestionNos(ordered[i].No, ordered[j].No) < 0
		})
		unchanged := true
		for i, row := range ordered {
			if row.ID != cur[i].ID || row.OrderIndex != int32(i) {
				unchanged = false
				break
			}
		}
		if !unchanged {
			times := make([]time.Time, 0, len(cur)+1)
			times = append(times, livePaper.UpdatedAt)
			for _, c := range cur {
				times = append(times, c.UpdatedAt)
			}
			stamp := nextUpdatedAt(s.now(), times...)
			for i := range ordered {
				ordered[i].OrderIndex = int32(i)
				ordered[i].UpdatedAt = stamp
			}
			if err := syncPaperItemOrderTx(r.Context(), qtx, livePaper.ID, ordered, stamp); err != nil {
				return nil, err
			}
			if err := qtx.TouchPaperUpdatedAt(r.Context(), sqlcgen.TouchPaperUpdatedAtParams{
				ID: livePaper.ID, UpdatedAt: stamp,
			}); err != nil {
				return nil, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return nil, err
		}
		return ordered, nil
	})
	if err != nil {
		return err
	}
	views := make([]PaperQuestionView, 0, len(sorted))
	for _, q := range sorted {
		views = append(views, pqRowToView(
			q.ID, q.PaperID, q.OwnerID, q.QuestionID, q.OrderIndex, q.No, q.Kind, q.MaxScore,
			q.PartScoresOverride, q.StemLatex, q.OptionsJson, q.StructuredOptions, q.OptionLayout, q.Parts,
			q.AnswerLatex, q.AnalysisLatex, q.AnswerSource, q.FigureKind, q.DiagramSpec,
			q.FigureSvg, q.FigureTikz, q.FigureCaption, q.FigureImageKey, q.FigureMode,
			q.KnowledgePoints, q.Rubric, q.NormalizedText, q.HasEmbedding, q.EmbeddingSpace,
			q.CreatedAt, q.UpdatedAt,
		))
	}
	s.bridge.WriteJSON(w, http.StatusOK, views)
	return nil
}
