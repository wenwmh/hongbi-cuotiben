package grader

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// PaperQuestionCandidate matches stripEmbedding(paperQuestion) in mistakeIndexResult.candidates.
type PaperQuestionCandidate struct {
	ID                string          `json:"id"`
	PaperID           string          `json:"paperId"`
	OwnerID           string          `json:"ownerId"`
	QuestionID        *string         `json:"questionId"`
	OrderIndex        int32           `json:"orderIndex"`
	No                string          `json:"no"`
	Kind              string          `json:"kind"`
	MaxScore          float64         `json:"maxScore"`
	StemLatex         string          `json:"stemLatex"`
	OptionsJson       json.RawMessage `json:"optionsJson"`
	StructuredOptions json.RawMessage `json:"structuredOptions"`
	OptionLayout      string          `json:"optionLayout"`
	Parts             json.RawMessage `json:"parts"`
	AnswerLatex       string          `json:"answerLatex"`
	AnalysisLatex     string          `json:"analysisLatex"`
	AnswerSource      string          `json:"answerSource"`
	FigureKind        string          `json:"figureKind"`
	DiagramSpec       json.RawMessage `json:"diagramSpec"`
	FigureSvg         *string         `json:"figureSvg"`
	FigureTikz        *string         `json:"figureTikz"`
	FigureCaption     *string         `json:"figureCaption"`
	FigureImageKey    *string         `json:"figureImageKey"`
	FigureMode        string          `json:"figureMode"`
	KnowledgePoints   []string        `json:"knowledgePoints"`
	Rubric            json.RawMessage `json:"rubric"`
	NormalizedText    string          `json:"normalizedText"`
	HasEmbedding      bool            `json:"hasEmbedding"`
	EmbeddingSpace    string          `json:"embeddingSpace"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
}

type mistakeIndexResp struct {
	Mistake    MistakeView              `json:"mistake"`
	Candidates []PaperQuestionCandidate `json:"candidates"`
}

// Route #5: POST /api/mistakes/{id}/index
func (s *Service) handleMistakeIndex(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	snap, err := s.q.GetMistakeByID(r.Context(), id)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, snap.OwnerID); err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	normText := snap.NormalizedText
	if normText == "" {
		normText = agent.NormalizeLatexForSearch(snap.StemLatex, nil)
	}
	embedInput := normText
	if embedInput == "" {
		embedInput = snap.StemLatex
	}
	opCtx, cancel := context.WithTimeout(r.Context(), s.searchTimeout)
	defer cancel()
	vec, space, err := s.embedForOwner(opCtx, snap.OwnerID, embedInput)
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "错题索引超时，请重试")
	}
	if len(vec) != agent.EmbeddingDim {
		return errConflict("错题已更新，请重新索引")
	}

	pv := pgvector.NewVector(vec)
	var saved mistakeDBRow
	err = s.withTx(r.Context(), func(_ pgx.Tx, qtx *sqlcgen.Queries) error {
		live, err := qtx.LockMistakeByID(r.Context(), snap.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return errConflict("错题已更新，请重新索引")
			}
			return err
		}
		// Optimistic concurrency guard: reject stale snapshot if updated concurrently.
		if !live.UpdatedAt.Equal(snap.UpdatedAt) ||
			live.StemLatex != snap.StemLatex ||
			live.NormalizedText != snap.NormalizedText {
			return errConflict("错题已更新，请重新索引")
		}
		upd, err := qtx.UpdateMistakeVector(r.Context(), sqlcgen.UpdateMistakeVectorParams{
			ID:             live.ID,
			NormalizedText: normText,
			Column3:        &pv,
			EmbeddingSpace: space,
			UpdatedAt:      NextMonotonicTime(live.UpdatedAt),
		})
		if err != nil {
			return err
		}
		saved = rowFromUpdateVector(upd)
		return nil
	})
	if err != nil {
		return err
	}
	if !saved.HasEmbedding {
		return errConflict("错题已更新，请重新索引")
	}

	enriched, err := s.attachTeacherSources(r.Context(), []mistakeDBRow{saved}, nil)
	if err != nil {
		return err
	}
	pqRows, err := s.q.SearchNearestPaperQuestions(r.Context(), sqlcgen.SearchNearestPaperQuestionsParams{
		OwnerID: snap.OwnerID,
		Column2: saved.EmbeddingSpace,
		Column3: &pv,
		Limit:   3,
	})
	if err != nil {
		return err
	}
	candidates := make([]PaperQuestionCandidate, 0, len(pqRows))
	for _, pq := range pqRows {
		diag := json.RawMessage("null")
		if len(pq.DiagramSpec) > 0 && string(pq.DiagramSpec) != "null" {
			diag = json.RawMessage(pq.DiagramSpec)
		}
		qidCopy := pq.QuestionID
		candidates = append(candidates, PaperQuestionCandidate{
			ID: pq.ID, PaperID: pq.PaperID, OwnerID: pq.OwnerID, QuestionID: &qidCopy,
			OrderIndex: pq.OrderIndex, No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore,
			StemLatex: pq.StemLatex, OptionsJson: nonEmptyJSONArr(pq.OptionsJson),
			StructuredOptions: nonEmptyJSONArr(pq.StructuredOptions), OptionLayout: pq.OptionLayout,
			Parts: nonEmptyJSONArr(pq.Parts), AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex,
			AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind, DiagramSpec: diag,
			FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
			FigureImageKey: pq.FigureImageKey, FigureMode: pq.FigureMode,
			KnowledgePoints: parseStringSliceJSON(pq.KnowledgePoints), Rubric: nonEmptyJSONArr(pq.Rubric),
			NormalizedText: pq.NormalizedText, HasEmbedding: pq.HasEmbedding,
			EmbeddingSpace: pq.EmbeddingSpace, CreatedAt: FormatISOTime(pq.CreatedAt),
			UpdatedAt: FormatISOTime(pq.UpdatedAt),
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, mistakeIndexResp{
		Mistake: enriched[0], Candidates: candidates,
	})
	return nil
}
