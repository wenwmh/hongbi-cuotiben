package pool

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func parseBoolQuery(raw string) bool {
	v := strings.ToLower(strings.TrimSpace(raw))
	return v == "1" || v == "true" || v == "yes"
}

func (s *Service) handleListQuestions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qv := r.URL.Query()
	rawQ := strings.TrimSpace(qv.Get("q"))
	if rawQ != "" {
		if n, ok := utf16Len(rawQ); !ok || n > 400 || strings.ContainsRune(rawQ, 0) {
			return errBad("数据校验失败")
		}
	}
	mode := strings.TrimSpace(qv.Get("mode"))
	if mode == "" {
		mode = "hybrid"
	}
	if mode != "keyword" && mode != "hybrid" && mode != "rerank" {
		return errBad("数据校验失败")
	}

	poolStatus := strings.TrimSpace(qv.Get("poolStatus"))
	if poolStatus != "" && poolStatus != "all" && !validPoolStatus(poolStatus) {
		return errBad("数据校验失败")
	}
	kind := strings.TrimSpace(qv.Get("kind"))
	if kind != "" && !validQuestionKind(kind) {
		return errBad("数据校验失败")
	}
	subject := strings.TrimSpace(qv.Get("subject"))
	if subject != "" && !validSafeText(subject, 200) {
		return errBad("数据校验失败")
	}

	targetOwnerID := actor.ID
	if reqOwner := strings.TrimSpace(qv.Get("ownerId")); reqOwner != "" {
		if !validateID(reqOwner) {
			return errBad("数据校验失败")
		}
		if actor.Role == "admin" {
			targetOwnerID = reqOwner
		}
	}

	paperID := strings.TrimSpace(qv.Get("paperId"))
	if paperID != "" && !validateID(paperID) {
		return errBad("数据校验失败")
	}
	excludePaperID := strings.TrimSpace(qv.Get("excludePaperId"))
	if excludePaperID != "" && !validateID(excludePaperID) {
		return errBad("数据校验失败")
	}
	topicID := strings.TrimSpace(qv.Get("topicId"))
	if topicID != "" && !validateID(topicID) {
		return errBad("数据校验失败")
	}

	limit := 50
	if rawLimit := strings.TrimSpace(qv.Get("limit")); rawLimit != "" {
		v, err := strconv.Atoi(rawLimit)
		if err != nil || v < 1 || v > 200 {
			return errBad("数据校验失败")
		}
		limit = v
	}
	offset := 0
	if rawOffset := strings.TrimSpace(qv.Get("offset")); rawOffset != "" {
		v, err := strconv.Atoi(rawOffset)
		if err != nil || v < 0 {
			return errBad("数据校验失败")
		}
		offset = v
	}

	filter := questionListFilter{
		ClassID: qv.Get("classId"), PrimaryTopic: qv.Get("primaryTopic"), Difficulty: qv.Get("difficulty"),
		Source: qv.Get("assessmentSource"), PendingVector: parseBoolQuery(qv.Get("pendingVector")), HideTested: parseBoolQuery(qv.Get("hideTested")),
		OwnerID:           targetOwnerID,
		IncludeIncomplete: poolStatus == "all",
		Kind:              kind,
		Subject:           subject,
		PaperID:           paperID,
		ExcludePaperID:    excludePaperID,
		TopicID:           topicID,
		Summary:           parseBoolQuery(qv.Get("summary")) || parseBoolQuery(qv.Get("lite")),
	}
	if !validClassificationFilter(filter.Difficulty, filter.Source) {
		return errBad("无效难度或来源")
	}
	if filter.ClassID != "" && !validateID(filter.ClassID) || !validSafeText(filter.PrimaryTopic, 200) {
		return errBad("无效班级或考点")
	}
	if poolStatus != "" && poolStatus != "all" {
		filter.PoolStatus = poolStatus
	}

	if rawQ != "" {
		if qv.Get("structured") == "1" && mode == "hybrid" {
			mode = "structured"
		}
		resp, err := s.searchQuestionPage(r.Context(), actor.ID, filter, rawQ, mode, limit, offset)
		if err != nil {
			return err
		}
		if err := s.attachLiveUsageCounts(r.Context(), resp.Items, filter.ClassID, filter.Summary); err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusOK, resp)
		return nil
	}

	items, total, err := s.queryQuestionsPage(r.Context(), filter, limit, offset)
	if err != nil {
		return err
	}
	if err := s.attachLiveUsageCounts(r.Context(), items, filter.ClassID, filter.Summary); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, ListPoolQuestionsResponse{
		Items: items,
		Total: total,
	})
	return nil
}

func (s *Service) attachLiveUsageCounts(ctx context.Context, items []PoolQuestionView, classID string, summary bool) error {
	if len(items) == 0 {
		return nil
	}
	ids := make([]string, len(items))
	for i := range items {
		ids[i] = items[i].ID
	}
	counts, err := s.loadLiveUsageCounts(ctx, ids)
	if err != nil {
		return err
	}
	for i := range items {
		items[i].UsageCount = counts[items[i].ID]
		items[i].Summary = summary
	}
	return s.projectQuestions(ctx, items, classID)
}

func (s *Service) handleGetQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	if !validateID(qid) {
		return errBad("数据校验失败")
	}

	classID := r.URL.Query().Get("classId")
	if classID != "" && !validateID(classID) {
		return errBad("无效班级")
	}
	row, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, row.OwnerID); err != nil {
		return err
	}

	slots, err := s.q.ListPaperSlotsForQuestion(r.Context(), row.ID)
	if err != nil {
		return err
	}
	counts, err := s.loadLiveUsageCounts(r.Context(), []string{row.ID})
	if err != nil {
		return err
	}

	papers := make([]PaperRefView, 0, len(slots))
	for _, sl := range slots {
		title := sl.PaperTitle
		if actor.Role != "admin" && sl.PaperOwnerID != actor.ID {
			title = "其他教师的试卷"
		}
		papers = append(papers, PaperRefView{
			PaperID:  sl.PaperID,
			Title:    title,
			No:       sl.No,
			MaxScore: sl.MaxScore,
		})
	}

	view := poolRowFromGet(row, counts[row.ID], true)
	if err := s.projectOne(r.Context(), &view, classID); err != nil {
		return err
	}
	detail := PoolQuestionDetailView{PoolQuestionView: view, Papers: papers}
	if err := s.pool.QueryRow(r.Context(), `SELECT evidence_image_key,panel_evidence FROM questions
 WHERE id=$1 AND owner_id=$2`, row.ID, row.OwnerID).Scan(&detail.EvidenceImageKey, &detail.PanelEvidence); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Service) handleVerifyQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	if !validateID(qid) {
		return errBad("数据校验失败")
	}

	// Pre-check ownership lock-free before acquiring FOR UPDATE row lock.
	pre, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	view, err := withLockOrderRetry(r.Context(), func() (PoolQuestionView, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return PoolQuestionView{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		live, err := qtx.LockQuestionByID(r.Context(), qid)
		if err != nil {
			if db.IsNotFound(err) {
				return PoolQuestionView{}, errNotFound("记录不存在")
			}
			return PoolQuestionView{}, err
		}
		if err := requireOwnerOrAdmin(actor, live.OwnerID); err != nil {
			return PoolQuestionView{}, err
		}
		if live.PoolStatus == "incomplete" {
			return PoolQuestionView{}, errConflict("占位题缺少完整题干，请先补充原题内容后再确认入库")
		}
		liveOpts := parseStructuredOptionsJSON(live.StructuredOptions)
		liveParts := parsePartsJSON(live.Parts)
		pendingVec := domainpolicy.PendingVectorReview(live.FigureKind, derefStr(live.FigureSvg), live.ReviewedSvgHash)
		if msg := checkQuestionVerifyReadiness(
			live.StemLatex, live.AnalysisLatex, live.FigureKind, live.OptionLayout,
			live.FigureImageKey, live.FigureSvg, live.FigureTikz,
			hasNonNullJSONBytes(live.DiagramSpec), liveOpts, liveParts, false,
			live.HasAnswerConflict, live.MathWitnessStatus, pendingVec,
		); msg != "" {
			return PoolQuestionView{}, errConflict(msg)
		}

		var out PoolQuestionView
		if live.PoolStatus == "verified" && !needsTeacherAnswerSource(live.AnswerSource) {
			out = poolRowFromLock(live)
		} else {
			stamp := nextUpdatedAt(s.nowFn, live.UpdatedAt)
			updated, err := qtx.UpdateQuestionVerify(r.Context(), sqlcgen.UpdateQuestionVerifyParams{
				ID:        live.ID,
				UpdatedAt: stamp,
			})
			if err != nil {
				return PoolQuestionView{}, err
			}
			out = poolRowFromVerify(updated)
			linkedItems, err := qtx.LockPaperItemsByQuestionID(r.Context(), out.ID)
			if err != nil {
				return PoolQuestionView{}, err
			}
			linkedSlotIDs := make([]string, len(linkedItems))
			for i, it := range linkedItems {
				linkedSlotIDs[i] = it.ID
			}
			if err := s.syncLinkedMistakesTx(r.Context(), tx, errataSyncParams{
				Updated:           out,
				HasAnswerConflict: updated.HasAnswerConflict,
				MathWitnessStatus: updated.MathWitnessStatus,
				IsPlaceholderStem: updated.IsPlaceholderStem,
				PartsRaw:          updated.Parts,
				Stamp:             stamp,
				RetiredKeys:       make(map[string]struct{}),
			}, linkedSlotIDs); err != nil {
				return PoolQuestionView{}, err
			}
		}

		if err := tx.Commit(r.Context()); err != nil {
			return PoolQuestionView{}, err
		}
		return out, nil
	})
	if err != nil {
		return err
	}
	counts, err := s.loadLiveUsageCounts(r.Context(), []string{view.ID})
	if err == nil {
		view.UsageCount = counts[view.ID]
	}
	if err := s.projectOne(r.Context(), &view, ""); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, view)
	return nil
}

func poolRowFromGet(r sqlcgen.GetQuestionByIDRow, liveUsage int, hasLive bool) PoolQuestionView {
	return buildPoolQuestionView(poolQuestionRowFields{
		ID: r.ID, OwnerID: r.OwnerID, PoolStatus: r.PoolStatus, Subject: r.Subject, Kind: r.Kind,
		DefaultMaxScore: r.DefaultMaxScore, StemLatex: r.StemLatex, OptionsJson: r.OptionsJson,
		StructuredOptions: r.StructuredOptions, OptionLayout: r.OptionLayout, Parts: r.Parts,
		AnswerLatex: r.AnswerLatex, AnalysisLatex: r.AnalysisLatex, AnswerSource: r.AnswerSource,
		FigureKind: r.FigureKind, DiagramSpec: r.DiagramSpec, FigureSvg: r.FigureSvg,
		FigureTikz: r.FigureTikz, FigureCaption: r.FigureCaption, FigureImageKey: r.FigureImageKey,
		FigureMode: r.FigureMode, KnowledgePoints: r.KnowledgePoints, Rubric: r.Rubric,
		ContentFingerprint: r.ContentFingerprint, VariantOfID: r.VariantOfID, UsageCount: r.UsageCount,
		NormalizedText: r.NormalizedText, HasEmbedding: r.HasEmbedding, EmbeddingSpace: r.EmbeddingSpace,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}, liveUsage, hasLive)
}

func poolRowFromLock(r sqlcgen.LockQuestionByIDRow) PoolQuestionView {
	return buildPoolQuestionView(poolQuestionRowFields{
		ID: r.ID, OwnerID: r.OwnerID, PoolStatus: r.PoolStatus, Subject: r.Subject, Kind: r.Kind,
		DefaultMaxScore: r.DefaultMaxScore, StemLatex: r.StemLatex, OptionsJson: r.OptionsJson,
		StructuredOptions: r.StructuredOptions, OptionLayout: r.OptionLayout, Parts: r.Parts,
		AnswerLatex: r.AnswerLatex, AnalysisLatex: r.AnalysisLatex, AnswerSource: r.AnswerSource,
		FigureKind: r.FigureKind, DiagramSpec: r.DiagramSpec, FigureSvg: r.FigureSvg,
		FigureTikz: r.FigureTikz, FigureCaption: r.FigureCaption, FigureImageKey: r.FigureImageKey,
		FigureMode: r.FigureMode, KnowledgePoints: r.KnowledgePoints, Rubric: r.Rubric,
		ContentFingerprint: r.ContentFingerprint, VariantOfID: r.VariantOfID, UsageCount: r.UsageCount,
		NormalizedText: r.NormalizedText, HasEmbedding: r.HasEmbedding, EmbeddingSpace: r.EmbeddingSpace,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}, 0, false)
}

func poolRowFromVerify(r sqlcgen.UpdateQuestionVerifyRow) PoolQuestionView {
	return buildPoolQuestionView(poolQuestionRowFields{
		ID: r.ID, OwnerID: r.OwnerID, PoolStatus: r.PoolStatus, Subject: r.Subject, Kind: r.Kind,
		DefaultMaxScore: r.DefaultMaxScore, StemLatex: r.StemLatex, OptionsJson: r.OptionsJson,
		StructuredOptions: r.StructuredOptions, OptionLayout: r.OptionLayout, Parts: r.Parts,
		AnswerLatex: r.AnswerLatex, AnalysisLatex: r.AnalysisLatex, AnswerSource: r.AnswerSource,
		FigureKind: r.FigureKind, DiagramSpec: r.DiagramSpec, FigureSvg: r.FigureSvg,
		FigureTikz: r.FigureTikz, FigureCaption: r.FigureCaption, FigureImageKey: r.FigureImageKey,
		FigureMode: r.FigureMode, KnowledgePoints: r.KnowledgePoints, Rubric: r.Rubric,
		ContentFingerprint: r.ContentFingerprint, VariantOfID: r.VariantOfID, UsageCount: r.UsageCount,
		NormalizedText: r.NormalizedText, HasEmbedding: r.HasEmbedding, EmbeddingSpace: r.EmbeddingSpace,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}, 0, false)
}
