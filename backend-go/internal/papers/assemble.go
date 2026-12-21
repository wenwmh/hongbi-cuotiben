package papers

import (
	"context"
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
		if it.MaxScore != nil && (*it.MaxScore < 0 || *it.MaxScore > 100000) {
			return errBadRequest("数据校验失败")
		}
		uniqueQIDs = append(uniqueQIDs, it.QuestionID)
	}
	uniqueQIDs = uniqueNonEmptySorted(uniqueQIDs)

	pid := uuid.NewString()
	at := s.now()

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	lockedQs, err := qtx.LockQuestionsByIDs(r.Context(), uniqueQIDs)
	if err != nil {
		return err
	}
	qByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(lockedQs))
	for _, q := range lockedQs {
		if q.OwnerID != actor.ID {
			return errForbidden("没有权限")
		}
		qByID[q.ID] = q
	}
	if len(qByID) != len(uniqueQIDs) {
		return errNotFound("记录不存在")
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
			return errBadRequest("题号「" + no + "」重复")
		}
		seenNos[normNo] = true
		maxScore, override, err := resolveCompositeSlotScores(parseQuestionParts(q.Parts), q.DefaultMaxScore, it.MaxScore, it.PartScoresOverride)
		if err != nil {
			return err
		}
		usageInc[q.ID]++
		slots = append(slots, resolvedSlot{q: q, no: no, orderIdx: int32(i), maxScore: maxScore, override: override})
	}

	paperRow, err := qtx.InsertPaper(r.Context(), sqlcgen.InsertPaperParams{
		ID: pid, OwnerID: actor.ID, Title: title, Subject: strings.TrimSpace(req.Subject),
		SourceFiles: json.RawMessage("[]"), AnswerFiles: json.RawMessage("[]"),
		PageCount: 0, Status: "done", ProgressText: "已从题池组卷",
		FullLatex: "", SourceKind: "library", CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		return err
	}

	savedViews := make([]PaperQuestionView, 0, len(slots))
	for _, sl := range slots {
		pq, err := writeSlotTx(r.Context(), qtx, paperRow.ID, paperRow.OwnerID, sl.q, sl.no, sl.orderIdx, sl.maxScore, sl.override, sl.q.FigureImageKey, at)
		if err != nil {
			return err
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
			return err
		}
	}
	allPQs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), paperRow.ID)
	if err != nil {
		return err
	}
	fullLatex := renderPaperFullLatex(paperRow.Title, allPQs)
	if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
		ID: paperRow.ID, FullLatex: fullLatex, UpdatedAt: at,
	}); err != nil {
		return err
	}
	paperRow.FullLatex = fullLatex
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, map[string]any{
		"paper":     toPaperView(paperRow),
		"questions": savedViews,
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
	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	livePaper, err := qtx.LockPaperByID(r.Context(), paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, livePaper.OwnerID); err != nil {
		return err
	}
	if livePaper.Status != "done" {
		return errConflict("试卷尚未完成")
	}
	cur, err := qtx.ListPaperQuestionsByPaperID(r.Context(), livePaper.ID)
	if err != nil {
		return err
	}
	sorted := append([]sqlcgen.ListPaperQuestionsByPaperIDRow(nil), cur...)
	sort.SliceStable(sorted, func(i, j int) bool {
		return ComparePaperQuestionNos(sorted[i].No, sorted[j].No) < 0
	})
	unchanged := true
	for i, row := range sorted {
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
		for i, row := range sorted {
			if row.OrderIndex != int32(i) {
				if err := qtx.UpdatePaperQuestionOrder(r.Context(), sqlcgen.UpdatePaperQuestionOrderParams{
					ID: row.ID, OrderIndex: int32(i), UpdatedAt: stamp,
				}); err != nil {
					return err
				}
				sorted[i].OrderIndex = int32(i)
				sorted[i].UpdatedAt = stamp
			}
		}
		if err := syncPaperItemOrderTx(r.Context(), qtx, livePaper.ID, sorted, stamp); err != nil {
			return err
		}
		if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
			ID: livePaper.ID, FullLatex: renderPaperFullLatex(livePaper.Title, sorted), UpdatedAt: stamp,
		}); err != nil {
			return err
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	views := make([]PaperQuestionView, 0, len(sorted))
	for _, q := range sorted {
		views = append(views, toPaperQuestionView(
			q.ID, q.PaperID, q.OwnerID, q.QuestionID, q.OrderIndex, q.No, q.Kind, q.MaxScore,
			q.StemLatex, q.OptionsJson, q.StructuredOptions, q.OptionLayout, q.Parts,
			q.AnswerLatex, q.AnalysisLatex, q.AnswerSource, q.FigureKind, q.DiagramSpec,
			q.FigureSvg, q.FigureTikz, q.FigureCaption, q.FigureImageKey, q.FigureMode,
			q.KnowledgePoints, q.Rubric, q.NormalizedText, q.HasEmbedding, q.EmbeddingSpace,
			q.CreatedAt, q.UpdatedAt,
		))
	}
	s.bridge.WriteJSON(w, http.StatusOK, views)
	return nil
}

func writeSlotTx(
	ctx context.Context, qtx *sqlcgen.Queries, paperID, ownerID string,
	q sqlcgen.LockQuestionsByIDsRow, no string, orderIdx int32, maxScore float64,
	override map[string]float64, figKey *string, at time.Time,
) (PaperQuestionView, error) {
	slotID := uuid.NewString()
	var overJSON []byte
	if override != nil {
		overJSON = mustJSON(override)
	}
	if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
		ID: slotID, PaperID: paperID, QuestionID: q.ID, OwnerID: ownerID,
		OrderIndex: orderIdx, No: no, MaxScore: maxScore,
		PartScoresOverride: overJSON, RubricOverride: nil, CreatedAt: at, UpdatedAt: at,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	effParts := applyPartScoresOverride(parseQuestionParts(q.Parts), override)
	pq, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &q.ID,
		OrderIndex: orderIdx, No: no, Kind: q.Kind, MaxScore: maxScore,
		StemLatex: q.StemLatex, OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
		OptionLayout: q.OptionLayout, Parts: mustJSON(effParts), AnswerLatex: q.AnswerLatex,
		AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource, FigureKind: q.FigureKind,
		DiagramSpec: q.DiagramSpec, FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz,
		FigureCaption: q.FigureCaption, FigureImageKey: figKey, FigureMode: q.FigureMode,
		KnowledgePoints: q.KnowledgePoints, Rubric: q.Rubric, NormalizedText: q.NormalizedText,
		Column27: "", EmbeddingSpace: q.EmbeddingSpace, CreatedAt: at, UpdatedAt: at, Column31: false,
	})
	if err != nil {
		return PaperQuestionView{}, err
	}
	return toPaperQuestionView(
		pq.ID, pq.PaperID, pq.OwnerID, pq.QuestionID, pq.OrderIndex, pq.No, pq.Kind, pq.MaxScore,
		pq.StemLatex, pq.OptionsJson, pq.StructuredOptions, pq.OptionLayout, pq.Parts,
		pq.AnswerLatex, pq.AnalysisLatex, pq.AnswerSource, pq.FigureKind, pq.DiagramSpec,
		pq.FigureSvg, pq.FigureTikz, pq.FigureCaption, pq.FigureImageKey, pq.FigureMode,
		pq.KnowledgePoints, pq.Rubric, pq.NormalizedText, pq.HasEmbedding, pq.EmbeddingSpace,
		pq.CreatedAt, pq.UpdatedAt,
	), nil
}

func writeSlotFromUpsertedTx(
	ctx context.Context, qtx *sqlcgen.Queries, paperID, ownerID string,
	q sqlcgen.UpsertQuestionRow, no string, orderIdx int32, maxScore float64,
	override map[string]float64, figKey *string, embVec string, at time.Time,
) (PaperQuestionView, error) {
	slotID := uuid.NewString()
	if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
		ID: slotID, PaperID: paperID, QuestionID: q.ID, OwnerID: ownerID,
		OrderIndex: orderIdx, No: no, MaxScore: maxScore, CreatedAt: at, UpdatedAt: at,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	pq, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: slotID, PaperID: paperID, OwnerID: ownerID, QuestionID: &q.ID,
		OrderIndex: orderIdx, No: no, Kind: q.Kind, MaxScore: maxScore,
		StemLatex: q.StemLatex, OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
		OptionLayout: q.OptionLayout, Parts: q.Parts, AnswerLatex: q.AnswerLatex,
		AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource, FigureKind: q.FigureKind,
		DiagramSpec: q.DiagramSpec, FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz,
		FigureCaption: q.FigureCaption, FigureImageKey: figKey, FigureMode: q.FigureMode,
		KnowledgePoints: q.KnowledgePoints, Rubric: q.Rubric, NormalizedText: q.NormalizedText,
		Column27: embVec, EmbeddingSpace: q.EmbeddingSpace, CreatedAt: at, UpdatedAt: at, Column31: false,
	})
	if err != nil {
		return PaperQuestionView{}, err
	}
	return toPaperQuestionView(
		pq.ID, pq.PaperID, pq.OwnerID, pq.QuestionID, pq.OrderIndex, pq.No, pq.Kind, pq.MaxScore,
		pq.StemLatex, pq.OptionsJson, pq.StructuredOptions, pq.OptionLayout, pq.Parts,
		pq.AnswerLatex, pq.AnalysisLatex, pq.AnswerSource, pq.FigureKind, pq.DiagramSpec,
		pq.FigureSvg, pq.FigureTikz, pq.FigureCaption, pq.FigureImageKey, pq.FigureMode,
		pq.KnowledgePoints, pq.Rubric, pq.NormalizedText, pq.HasEmbedding, pq.EmbeddingSpace,
		pq.CreatedAt, pq.UpdatedAt,
	), nil
}

func syncPaperItemOrderTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string, ordered []sqlcgen.ListPaperQuestionsByPaperIDRow, stamp time.Time) error {
	items, err := qtx.ListPaperItemsByPaperID(ctx, paperID)
	if err != nil || len(items) == 0 {
		return err
	}
	byID := make(map[string]sqlcgen.PaperItem, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	for _, pq := range ordered {
		if it, ok := byID[pq.ID]; ok && it.OrderIndex != pq.OrderIndex {
			if err := qtx.UpdatePaperItemOrder(ctx, sqlcgen.UpdatePaperItemOrderParams{
				ID: it.ID, OrderIndex: pq.OrderIndex, UpdatedAt: stamp,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

func reindexNaturalOrderIfApplicableTx(ctx context.Context, qtx *sqlcgen.Queries, paperID string, stamp time.Time, saved *PaperQuestionView) error {
	all, err := qtx.ListPaperQuestionsByPaperID(ctx, paperID)
	if err != nil || len(all) <= 1 {
		return err
	}
	for _, row := range all {
		if !hasNaturalQuestionOrder(row.No) {
			return nil
		}
	}
	sorted := append([]sqlcgen.ListPaperQuestionsByPaperIDRow(nil), all...)
	sort.SliceStable(sorted, func(i, j int) bool {
		return ComparePaperQuestionNos(sorted[i].No, sorted[j].No) < 0
	})
	for i, row := range sorted {
		if row.OrderIndex != int32(i) {
			if err := qtx.UpdatePaperQuestionOrder(ctx, sqlcgen.UpdatePaperQuestionOrderParams{
				ID: row.ID, OrderIndex: int32(i), UpdatedAt: stamp,
			}); err != nil {
				return err
			}
			sorted[i].OrderIndex = int32(i)
			if saved != nil && row.ID == saved.ID {
				saved.OrderIndex = int32(i)
			}
		}
	}
	return syncPaperItemOrderTx(ctx, qtx, paperID, sorted, stamp)
}
