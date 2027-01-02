package papers

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

const (
	DocxMime            = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	PaperNotifyChannel  = "hongbi_paper_events"
	LocalEmbeddingSpace = agent.LocalEmbeddingSpace
	isoTimeMillis       = "2006-01-02T15:04:05.000Z"
)

// Actor represents an authenticated user bridged from httpx.
type Actor struct {
	ID       string
	Username string
	Role     string
}

// StatusError carries an HTTP status code, Chinese user message, and optional extra payload (e.g. 412 snapshot).
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
	Extra         map[string]any
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError unwraps a *StatusError.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func errBadRequest(msg string) error {
	return &StatusError{Status: http.StatusBadRequest, Message: msg}
}
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }
func errConflict(msg string) error  { return &StatusError{Status: http.StatusConflict, Message: msg} }
func errPrecondition(msg string, extra map[string]any) error {
	return &StatusError{Status: http.StatusPreconditionFailed, Message: msg, Extra: extra}
}

// Bridge adapts httpx auth, decoding, rate limiting, and error responses without circular imports.
type Bridge interface {
	RequireTeacher(r *http.Request) (Actor, error)
	CheckAILimit(userID string) error
	TakeAILimit(userID string) error
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

func formatTime(t time.Time) string {
	return t.UTC().Format(isoTimeMillis)
}

func nextUpdatedAt(now time.Time, prevs ...time.Time) time.Time {
	best := now.UTC().Truncate(time.Millisecond)
	for _, p := range prevs {
		if p.IsZero() {
			continue
		}
		cand := p.UTC().Truncate(time.Millisecond).Add(time.Millisecond)
		if cand.After(best) {
			best = cand
		}
	}
	return best
}

// SourceAsset matches papers.source_files / answer_files JSONB item.
type SourceAsset struct {
	Key   string `json:"key"`
	Mime  string `json:"mime"`
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

// StructuredOption matches @hongbi/schema structuredOption.
type StructuredOption struct {
	Key            string  `json:"key"`
	ContentLatex   string  `json:"contentLatex"`
	FigureSvg      *string `json:"figureSvg"`
	FigureImageKey *string `json:"figureImageKey"`
}

// RubricItem matches @hongbi/schema rubricItem.
type RubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

// QuestionPart matches @hongbi/schema questionPart.
type QuestionPart struct {
	OptionsJson       []string           `json:"optionsJson,omitempty"`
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

// PaperListSummary matches PR #74 GET /api/papers/summary lightweight response.
type PaperListSummary struct {
	ID                 string   `json:"id"`
	OwnerID            string   `json:"ownerId"`
	Title              string   `json:"title"`
	Subject            string   `json:"subject"`
	SourceKind         string   `json:"sourceKind"`
	Status             string   `json:"status"`
	PageCount          int32    `json:"pageCount"`
	ProgressText       string   `json:"progressText"`
	Error              *string  `json:"error"`
	SourceFileCount    int32    `json:"sourceFileCount"`
	AnswerFileCount    int32    `json:"answerFileCount"`
	AllSourceFilesWord bool     `json:"allSourceFilesWord"`
	QuestionCount      *int     `json:"questionCount,omitempty"`
	TotalScore         *float64 `json:"totalScore,omitempty"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
}

// PaperView matches @hongbi/schema paper.
type PaperView struct {
	ID               string        `json:"id"`
	OwnerID          string        `json:"ownerId"`
	Title            string        `json:"title"`
	Subject          string        `json:"subject"`
	SourceKind       string        `json:"sourceKind"`
	PromptTemplateID *string       `json:"promptTemplateId"`
	SourceFiles      []SourceAsset `json:"sourceFiles"`
	AnswerFiles      []SourceAsset `json:"answerFiles"`
	Status           string        `json:"status"`
	FullLatex        string        `json:"fullLatex"`
	PageCount        int32         `json:"pageCount"`
	ProgressText     string        `json:"progressText"`
	Error            *string       `json:"error"`
	QuestionCount    *int          `json:"questionCount,omitempty"`
	TotalScore       *float64      `json:"totalScore,omitempty"`
	CreatedAt        string        `json:"createdAt"`
	UpdatedAt        string        `json:"updatedAt"`
}

// PaperDetailView matches @hongbi/schema paperDetail.
type PaperDetailView struct {
	PaperView
	Questions []PaperQuestionView `json:"questions"`
}

// PaperQuestionView matches stripEmbedding(PaperQuestion).
type PaperQuestionView struct {
	ID                string                          `json:"id"`
	PaperID           string                          `json:"paperId"`
	OwnerID           string                          `json:"ownerId"`
	QuestionID        *string                         `json:"questionId"`
	OrderIndex        int32                           `json:"orderIndex"`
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
}

// PaperProgressEvent matches @hongbi/schema progressEvent (type='paper') for SSE and PG NOTIFY.
type PaperProgressEvent struct {
	Type         string `json:"type"`
	PaperID      string `json:"paperId"`
	Status       string `json:"status"`
	ProgressText string `json:"progressText"`
	PageCount    *int32 `json:"pageCount,omitempty"`
}

func toPaperView(p sqlcgen.Paper, fullLatex ...string) PaperView {
	fl := ""
	if len(fullLatex) > 0 {
		fl = fullLatex[0]
	}
	return PaperView{
		ID:               p.ID,
		OwnerID:          p.OwnerID,
		Title:            p.Title,
		Subject:          p.Subject,
		SourceKind:       p.SourceKind,
		PromptTemplateID: p.PromptTemplateID,
		SourceFiles:      parseSourceAssets(p.SourceFiles),
		AnswerFiles:      parseSourceAssets(p.AnswerFiles),
		Status:           p.Status,
		FullLatex:        fl,
		PageCount:        p.PageCount,
		ProgressText:     p.ProgressText,
		Error:            p.Error,
		CreatedAt:        formatTime(p.CreatedAt),
		UpdatedAt:        formatTime(p.UpdatedAt),
	}
}

func pqRowToView(
	id, paperID, ownerID, questionID string,
	orderIndex int32,
	no, kind string,
	maxScore float64,
	partScoresOverRaw []byte,
	stemLatex string,
	optionsRaw, structuredRaw []byte,
	optionLayout string,
	partsRaw []byte,
	answerLatex, analysisLatex, answerSource, figureKind string,
	diagramSpecRaw []byte,
	figureSvg, figureTikz, figureCaption, figureImageKey *string,
	figureMode string,
	kpRaw, rubricRaw []byte,
	normalizedText string,
	hasEmbedding bool,
	embeddingSpace string,
	createdAt, updatedAt time.Time,
) PaperQuestionView {
	var qidPtr *string
	if questionID != "" {
		qc := questionID
		qidPtr = &qc
	}
	parts := applyPartScoresOverride(parseQuestionParts(partsRaw), parsePartScoreOverrideMap(partScoresOverRaw))
	v := toPaperQuestionView(
		id, paperID, ownerID, qidPtr, orderIndex, no, kind, maxScore,
		stemLatex, optionsRaw, structuredRaw, optionLayout, partsRaw,
		answerLatex, analysisLatex, answerSource, figureKind, diagramSpecRaw,
		figureSvg, figureTikz, figureCaption, figureImageKey, figureMode,
		kpRaw, rubricRaw, normalizedText, hasEmbedding, embeddingSpace,
		createdAt, updatedAt,
	)
	v.Parts = parts
	return v
}

func toPaperQuestionView(
	id, paperID, ownerID string,
	questionID *string,
	orderIndex int32,
	no, kind string,
	maxScore float64,
	stemLatex string,
	optionsRaw, structuredRaw []byte,
	optionLayout string,
	partsRaw []byte,
	answerLatex, analysisLatex, answerSource, figureKind string,
	diagramSpecRaw []byte,
	figureSvg, figureTikz, figureCaption, figureImageKey *string,
	figureMode string,
	kpRaw, rubricRaw []byte,
	normalizedText string,
	hasEmbedding bool,
	embeddingSpace string,
	createdAt, updatedAt time.Time,
) PaperQuestionView {
	var diag json.RawMessage
	if len(diagramSpecRaw) > 0 && string(diagramSpecRaw) != "null" {
		diag = diagramSpecRaw
	} else {
		diag = json.RawMessage("null")
	}
	return PaperQuestionView{
		ID:                id,
		PaperID:           paperID,
		OwnerID:           ownerID,
		QuestionID:        questionID,
		OrderIndex:        orderIndex,
		No:                no,
		Kind:              kind,
		MaxScore:          maxScore,
		StemLatex:         stemLatex,
		OptionsJson:       parseStringSlice(optionsRaw),
		StructuredOptions: parseStructuredOptions(structuredRaw),
		OptionLayout:      optionLayout,
		Parts:             parseQuestionParts(partsRaw),
		AnswerLatex:       answerLatex,
		AnalysisLatex:     analysisLatex,
		AnswerSource:      answerSource,
		FigureKind:        figureKind,
		DiagramSpec:       diag,
		FigureSvg:         figureSvg,
		FigureTikz:        figureTikz,
		FigureCaption:     figureCaption,
		FigureImageKey:    figureImageKey,
		FigureMode:        figureMode,
		KnowledgePoints:   parseStringSlice(kpRaw),
		Rubric:            parseRubricItems(rubricRaw),
		NormalizedText:    normalizedText,
		EmbeddingSpace:    embeddingSpace,
		HasEmbedding:      hasEmbedding,
		CreatedAt:         formatTime(createdAt),
		UpdatedAt:         formatTime(updatedAt),
	}
}

func parseSourceAssets(raw []byte) []SourceAsset {
	if len(raw) == 0 {
		return []SourceAsset{}
	}
	var out []SourceAsset
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []SourceAsset{}
	}
	return out
}

func parseStringSlice(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseStructuredOptions(raw []byte) []StructuredOption {
	if len(raw) == 0 {
		return []StructuredOption{}
	}
	var out []StructuredOption
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []StructuredOption{}
	}
	return out
}

func parseRubricItems(raw []byte) []RubricItem {
	if len(raw) == 0 {
		return []RubricItem{}
	}
	var out []RubricItem
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []RubricItem{}
	}
	return out
}

func parseQuestionParts(raw []byte) []QuestionPart {
	if len(raw) == 0 {
		return []QuestionPart{}
	}
	var out []QuestionPart
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []QuestionPart{}
	}
	for i := range out {
		if out[i].StructuredOptions == nil {
			out[i].StructuredOptions = []StructuredOption{}
		}
		if out[i].Rubric == nil {
			out[i].Rubric = []RubricItem{}
		}
		if out[i].OptionLayout == "" {
			out[i].OptionLayout = "auto"
		}
		if out[i].Kind == "" {
			out[i].Kind = "written"
		}
	}
	return out
}
