package pool

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"

	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
)

// IndexVectorsArgs is the cross-module River job contract for asynchronous vector indexing.
type IndexVectorsArgs struct {
	QuestionIDs []string `json:"questionIds"`
	OwnerID     string   `json:"ownerId"`
}

func (IndexVectorsArgs) Kind() string { return "index_vectors" }

func (IndexVectorsArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

// StructuredOption matches @hongbi/schema structuredOption = z.strictObject({...}).
type StructuredOption struct {
	HasFigureSvg   bool    `json:"hasFigureSvg,omitempty"`
	Key            string  `json:"key"`
	ContentLatex   string  `json:"contentLatex"`
	FigureSvg      *string `json:"figureSvg"`
	FigureImageKey *string `json:"figureImageKey"`
}

// RubricItem matches @hongbi/schema rubricItem = z.strictObject({...}).
type RubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

// QuestionPart strictly matches @hongbi/schema questionPart = z.strictObject({...}).
// Required fields omit omitempty so maxScore: 0 and empty arrays serialize explicitly.
type QuestionPart struct {
	HasFigureSvg      bool               `json:"hasFigureSvg,omitempty"`
	FigureKind        string             `json:"figureKind,omitempty"`
	ID                string             `json:"id"`
	PartNo            string             `json:"partNo"`
	Kind              string             `json:"kind"`
	MaxScore          float64            `json:"maxScore"`
	StemLatex         string             `json:"stemLatex"`
	StructuredOptions []StructuredOption `json:"structuredOptions"`
	OptionLayout      string             `json:"optionLayout"`
	AnswerLatex       string             `json:"answerLatex"`
	AnalysisLatex     string             `json:"analysisLatex"`
	Rubric            []RubricItem       `json:"rubric"`
	FigureSvg         *string            `json:"figureSvg"`
	FigureImageKey    *string            `json:"figureImageKey"`
}

// InlineFigureInput matches @hongbi/schema inlineFigureImageInput.
type InlineFigureInput struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

// InlineOptionFigureInput matches papers optionFigureImages entries (array or map form).
type InlineOptionFigureInput struct {
	OptionKey string  `json:"optionKey"`
	PartID    *string `json:"partId"`
	Mime      string  `json:"mime"`
	Data      string  `json:"data"`
}

// MatchMeta matches @hongbi/schema mistakeMatchMeta.
type MatchMeta struct {
	Score        int      `json:"score"`
	Tier         string   `json:"tier"`
	Label        string   `json:"label"`
	Channels     []string `json:"channels"`
	MatchedTerms []string `json:"matchedTerms"`
	Reason       string   `json:"reason,omitempty"`
}

// PoolQuestionView matches stripEmbedding(PoolQuestion) + optional matchMeta.
type PoolQuestionView struct {
	Summary     bool         `json:"summary,omitempty"`
	Occurrences []Occurrence `json:"occurrences,omitempty"`
	classificationView
	ID                 string                          `json:"id"`
	OwnerID            string                          `json:"ownerId"`
	PoolStatus         string                          `json:"poolStatus"`
	Readiness          *domainpolicy.QuestionReadiness `json:"readiness,omitempty"`
	Subject            string                          `json:"subject"`
	Kind               string                          `json:"kind"`
	DefaultMaxScore    float64                         `json:"defaultMaxScore"`
	StemLatex          string                          `json:"stemLatex"`
	OptionsJson        []string                        `json:"optionsJson"`
	StructuredOptions  []StructuredOption              `json:"structuredOptions"`
	OptionLayout       string                          `json:"optionLayout"`
	Parts              []QuestionPart                  `json:"parts"`
	AnswerLatex        string                          `json:"answerLatex"`
	AnalysisLatex      string                          `json:"analysisLatex"`
	AnswerSource       string                          `json:"answerSource"`
	FigureKind         string                          `json:"figureKind"`
	DiagramSpec        json.RawMessage                 `json:"diagramSpec"`
	FigureSvg          *string                         `json:"figureSvg"`
	FigureTikz         *string                         `json:"figureTikz"`
	FigureCaption      *string                         `json:"figureCaption"`
	FigureImageKey     *string                         `json:"figureImageKey"`
	FigureMode         string                          `json:"figureMode"`
	KnowledgePoints    []string                        `json:"knowledgePoints"`
	Rubric             []RubricItem                    `json:"rubric"`
	ContentFingerprint string                          `json:"contentFingerprint"`
	VariantOfID        *string                         `json:"variantOfId"`
	UsageCount         int                             `json:"usageCount"`
	NormalizedText     string                          `json:"normalizedText"`
	EmbeddingSpace     string                          `json:"embeddingSpace"`
	HasEmbedding       bool                            `json:"hasEmbedding"`
	CreatedAt          string                          `json:"createdAt"`
	UpdatedAt          string                          `json:"updatedAt"`
	MatchMeta          *MatchMeta                      `json:"matchMeta,omitempty"`
}

// PaperRefView describes a paper slot referencing a pool question.
type PaperRefView struct {
	PaperID  string  `json:"paperId"`
	Title    string  `json:"title"`
	No       string  `json:"no"`
	MaxScore float64 `json:"maxScore"`
}

// PoolQuestionDetailView is returned by GET /api/questions/{id}.
type PoolQuestionDetailView struct {
	EvidenceImageKey *string           `json:"evidenceImageKey,omitempty"`
	PanelEvidence    map[string]string `json:"panelEvidence,omitempty"`
	PoolQuestionView
	Papers []PaperRefView `json:"papers"`
}

// SearchWindowMeta reports hybrid/rerank window boundaries for GET /api/questions?q=...
type SearchWindowMeta struct {
	Mode           string `json:"mode"`
	RankedCount    int    `json:"rankedCount,omitempty"`
	SemanticLimit  int    `json:"semanticLimit,omitempty"`
	CandidateLimit int    `json:"candidateLimit,omitempty"`
}

// ListPoolQuestionsResponse is returned by GET /api/questions.
type ListPoolQuestionsResponse struct {
	Degraded     bool               `json:"degraded,omitempty"`
	Items        []PoolQuestionView `json:"items"`
	Total        int                `json:"total"`
	SearchWindow *SearchWindowMeta  `json:"searchWindow,omitempty"`
}

// PaperQuestionView matches stripEmbedding(PaperQuestion) + matchMeta for POST /api/questions/search.
type PaperQuestionView struct {
	Occurrences       []Occurrence                    `json:"occurrences,omitempty"`
	ID                string                          `json:"id"`
	PaperID           string                          `json:"paperId"`
	OwnerID           string                          `json:"ownerId"`
	QuestionID        *string                         `json:"questionId"`
	OrderIndex        int                             `json:"orderIndex"`
	SourcePage        *int                            `json:"sourcePage,omitempty"`
	PoolStatus        string                          `json:"poolStatus,omitempty"`
	Readiness         *domainpolicy.QuestionReadiness `json:"readiness,omitempty"`
	No                string                          `json:"no"`
	Kind              string                          `json:"kind"`
	MaxScore          float64                         `json:"maxScore"`
	StemLatex         string                          `json:"stemLatex"`
	OptionsJson       []string                        `json:"optionsJson"`
	StructuredOptions []StructuredOption              `json:"structuredOptions"`
	OptionLayout      string                          `json:"optionLayout"`
	Parts             []QuestionPart                  `json:"parts"`
	AnswerLatex       string                          `json:"answerLatex"`
	AnalysisLatex     string                          `json:"analysisLatex"`
	AnswerSource      string                          `json:"answerSource"`
	FigureKind        string                          `json:"figureKind"`
	DiagramSpec       json.RawMessage                 `json:"diagramSpec"`
	FigureSvg         *string                         `json:"figureSvg"`
	FigureTikz        *string                         `json:"figureTikz"`
	FigureCaption     *string                         `json:"figureCaption"`
	FigureImageKey    *string                         `json:"figureImageKey"`
	FigureMode        string                          `json:"figureMode"`
	KnowledgePoints   []string                        `json:"knowledgePoints"`
	Rubric            []RubricItem                    `json:"rubric"`
	NormalizedText    string                          `json:"normalizedText"`
	EmbeddingSpace    string                          `json:"embeddingSpace"`
	HasEmbedding      bool                            `json:"hasEmbedding"`
	CreatedAt         string                          `json:"createdAt"`
	UpdatedAt         string                          `json:"updatedAt"`
	MatchMeta         *MatchMeta                      `json:"matchMeta,omitempty"`
}

// DeletePreviewPaperRef matches QuestionDeletePreviewPaperRef.
type DeletePreviewPaperRef struct {
	PaperID     string  `json:"paperId"`
	Title       string  `json:"title"`
	No          string  `json:"no"`
	Idle        bool    `json:"idle"`
	BlockReason *string `json:"blockReason"`
}

// DeletePreviewItem matches QuestionDeletePreviewItem plus cleaned plain-text stemPreview.
type DeletePreviewItem struct {
	ID          string                  `json:"id"`
	Category    string                  `json:"category"`
	UsageCount  int                     `json:"usageCount"`
	Reason      *string                 `json:"reason"`
	StemPreview string                  `json:"stemPreview"`
	Papers      []DeletePreviewPaperRef `json:"papers"`
}

// DeletePreviewSummary aggregates bucket counts.
type DeletePreviewSummary struct {
	Total      int `json:"total"`
	Direct     int `json:"direct"`
	Detachable int `json:"detachable"`
	Blocked    int `json:"blocked"`
}

// DeletePreviewResponse is returned by POST /api/questions/delete-preview.
type DeletePreviewResponse struct {
	Items   []DeletePreviewItem  `json:"items"`
	Summary DeletePreviewSummary `json:"summary"`
}

// TopicView matches @hongbi/schema topic.
type TopicView struct {
	ID        string `json:"id"`
	OwnerID   string `json:"ownerId"`
	Title     string `json:"title"`
	CreatedAt string `json:"createdAt"`
}

// OptRaw captures presence + raw JSON bytes to distinguish omitted, null, and concrete values.
type OptRaw struct {
	Set  bool
	Null bool
	Raw  json.RawMessage
}

func (o *OptRaw) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		o.Raw = nil
		return nil
	}
	o.Null = false
	o.Raw = append(json.RawMessage(nil), trimmed...)
	return nil
}

func unmarshalFiniteFloat(raw json.RawMessage) (float64, error) {
	var v float64
	if err := json.Unmarshal(raw, &v); err != nil {
		return 0, err
	}
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, errors.New("non-finite float")
	}
	return v, nil
}
