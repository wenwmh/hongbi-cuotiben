package grader

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"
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
	// Read the existing mistake vector only when its space is still authorized.
	// A missing or stale vector never prevents literal matching.
	saved := rowFromGetMistake(snap)
	enriched, err := s.attachTeacherSources(r.Context(), []mistakeDBRow{saved}, nil)
	if err != nil {
		return err
	}
	space := ""
	if snap.HasEmbedding {
		ctx, cancel := context.WithTimeout(r.Context(), agent.SearchEnhancementBudget)
		policy, policyErr := agent.ReadPolicy(ctx, s.pool, s.box, snap.OwnerID, "paper_questions")
		cancel()
		if policyErr == nil {
			space = policy.Space
		}
	}
	needle := firstNonEmpty(agent.NormalizeLatexForSearch(snap.StemLatex, nil), snap.NormalizedText, snap.Title)
	pqRows, err := s.q.SearchNearestPaperQuestions(r.Context(), sqlcgen.SearchNearestPaperQuestionsParams{
		OwnerID: snap.OwnerID, MistakeID: snap.ID, Needle: needle, Space: space,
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
