package grading

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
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
	for _, r := range rows {
		if r.Score != nil {
			total += *r.Score
		}
		maxTotal += r.MaxScore
		if r.Status != "ok" || r.Score == nil || r.Verdict == "review" || isPendingRecheckJSON(r.Recheck) {
			reviewCnt++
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
