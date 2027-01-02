package grading

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func shouldAutoLocalEmbedTx(ctx context.Context, q *sqlcgen.Queries, ownerID string) bool {
	u, err := q.GetUserByID(ctx, ownerID)
	if err != nil || u.Disabled {
		return false
	}
	var prefs agent.EmbeddingPrefs
	if json.Unmarshal(u.Prefs, &prefs) != nil || !prefs.InlineHash(false) {
		return false
	}
	if prefs.EmbeddingMode == "local" {
		return true
	}
	if prefs.ProviderID != "" {
		p, err := q.GetProviderWithOwner(ctx, prefs.ProviderID)
		if err == nil && !p.OwnerDisabled && (p.OwnerID == ownerID || p.Shared) && p.EmbeddingModel != nil && strings.TrimSpace(*p.EmbeddingModel) != "" {
			return false
		}
	}
	shared, err := q.ListActiveSharedProviders(ctx)
	if err != nil {
		return false
	}
	for _, p := range shared {
		if p.EmbeddingModel != nil && strings.TrimSpace(*p.EmbeddingModel) != "" {
			return false
		}
	}
	return true
}

func upsertMistakeRowTx(ctx context.Context, q *sqlcgen.Queries, m MistakeRow, updateEmbedding bool, embedLit string) (MistakeRow, error) {
	if isNullJSON(m.TopicIds) {
		m.TopicIds = []byte("[]")
	}
	if isNullJSON(m.Corrections) {
		m.Corrections = []byte("[]")
	}
	if isNullJSON(m.SimilarItems) {
		m.SimilarItems = []byte("[]")
	}
	if isNullJSON(m.HistoryResultIds) {
		m.HistoryResultIds = []byte("[]")
	}
	if m.FigureMode == "" {
		m.FigureMode = "auto"
	}
	if m.AttemptCount < 1 {
		m.AttemptCount = 1
	}
	row, err := q.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
		ID:                m.ID,
		OwnerID:           m.OwnerID,
		QuestionResultID:  m.QuestionResultID,
		PaperQuestionID:   m.PaperQuestionID,
		QuestionID:        m.QuestionID,
		Title:             m.Title,
		StemLatex:         m.StemLatex,
		StudentWrongLatex: m.StudentWrongLatex,
		AnalysisLatex:     m.AnalysisLatex,
		FigureSvg:         m.FigureSvg,
		FigureImageKey:    m.FigureImageKey,
		FigureMode:        m.FigureMode,
		TopicIds:          m.TopicIds,
		Favorite:          m.Favorite,
		Mastered:          m.Mastered,
		Corrections:       m.Corrections,
		SimilarItems:      m.SimilarItems,
		AttemptCount:      m.AttemptCount,
		HistoryResultIds:  m.HistoryResultIds,
		NormalizedText:    m.NormalizedText,
		Column21:          embedLit,
		EmbeddingSpace:    m.EmbeddingSpace,
		CreatedAt:         m.CreatedAt,
		UpdatedAt:         m.UpdatedAt,
		Column25:          updateEmbedding,
	})
	if err != nil {
		return MistakeRow{}, err
	}
	return mistakeFromAny(row), nil
}

func recomputeSubmissionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	sub sqlcgen.Submission,
	nowTime time.Time,
) (sqlcgen.Submission, *string, *string, error) {
	rows, err := q.ListQuestionResultsBySubmissionID(ctx, sub.ID)
	if err != nil {
		return sqlcgen.Submission{}, nil, nil, err
	}
	var total, maxTotal float64
	var reviewCnt int32
	placeholderIDs := make([]string, 0)
	for _, r := range rows {
		if r.Score != nil {
			total += *r.Score
		}
		maxTotal += r.MaxScore
		isPlaceholder := qno.IsPlaceholderQuestionNo(r.QuestionNo)
		if isPlaceholder {
			placeholderIDs = append(placeholderIDs, r.ID)
		}
		if r.Status != "ok" || r.Score == nil || r.Verdict == "review" || isPendingRecheckJSON(r.Recheck) || isPlaceholder {
			reviewCnt++
		}
	}
	if q != nil && q.DB() != nil {
		var dbReviewCnt int32
		if qErr := q.DB().QueryRow(ctx, `
			SELECT
				coalesce((
					SELECT count(*)::int FROM question_results r
					WHERE r.submission_id = $1
					  AND (r.status <> 'ok' OR r.score IS NULL OR r.verdict NOT IN ('correct','wrong','partial','blank') OR r.review_hold IS NOT NULL OR r.recheck->>'status' = 'pending' OR r.id = ANY($2::text[]))
				), 0)
				+ coalesce((
					SELECT CASE WHEN jsonb_typeof(s.grading_anomalies) = 'array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END
					FROM submissions s WHERE s.id = $1
				), 0)`, sub.ID, placeholderIDs).Scan(&dbReviewCnt); qErr == nil {
			reviewCnt = dbReviewCnt
		}
	}
	updated, err := q.UpdateSubmissionRecompute(ctx, sqlcgen.UpdateSubmissionRecomputeParams{
		ID:               sub.ID,
		TotalScore:       &total,
		MaxScore:         &maxTotal,
		NeedsReviewCount: reviewCnt,
		UpdatedAt:        nowTime,
	})
	if err != nil {
		return sqlcgen.Submission{}, nil, nil, err
	}
	return updated, sub.ExportKey, sub.ExportDetailedKey, nil
}

func isPendingRecheckJSON(raw []byte) bool {
	if len(raw) < 2 {
		return false
	}
	var rc struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(raw, &rc) == nil && rc.Status == "pending"
}
