package grading

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func shouldAutoLocalEmbedTx(ctx context.Context, q *sqlcgen.Queries, ownerID string) bool {
	u, err := q.GetUserByID(ctx, ownerID)
	if err != nil || u.Disabled {
		return false
	}
	var prefs struct {
		EmbeddingMode       string `json:"embeddingMode"`
		EmbeddingProviderID string `json:"embeddingProviderId"`
		ProviderID          string `json:"providerId"`
	}
	_ = json.Unmarshal(u.Prefs, &prefs)
	mode := prefs.EmbeddingMode
	if mode == "" {
		mode = "auto"
	}
	if mode == "off" || mode == "provider" {
		return false
	}
	if mode == "local" {
		return true
	}
	seen := make(map[string]bool)
	for _, pid := range []string{prefs.EmbeddingProviderID, prefs.ProviderID} {
		if pid == "" || seen[pid] {
			continue
		}
		seen[pid] = true
		p, pErr := q.GetProviderWithOwner(ctx, pid)
		if pErr != nil || p.OwnerDisabled || (p.OwnerID != ownerID && !p.Shared) {
			continue
		}
		return p.EmbeddingModel == nil || strings.TrimSpace(*p.EmbeddingModel) == ""
	}
	shared, err := q.ListActiveSharedProviders(ctx)
	if err == nil && len(shared) > 0 {
		sort.Slice(shared, func(i, j int) bool {
			ai := shared[i].EmbeddingModel != nil && *shared[i].EmbeddingModel != ""
			aj := shared[j].EmbeddingModel != nil && *shared[j].EmbeddingModel != ""
			if ai != aj {
				return ai
			}
			aAdm := shared[i].OwnerRole == "admin"
			jAdm := shared[j].OwnerRole == "admin"
			if aAdm != jAdm {
				return aAdm
			}
			if !shared[i].CreatedAt.Equal(shared[j].CreatedAt) {
				return shared[i].CreatedAt.After(shared[j].CreatedAt)
			}
			return shared[i].ID < shared[j].ID
		})
		return shared[0].EmbeddingModel == nil || strings.TrimSpace(*shared[0].EmbeddingModel) == ""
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
		if r.Status == "needs_review" {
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
