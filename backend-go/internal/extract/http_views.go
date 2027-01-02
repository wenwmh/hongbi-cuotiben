package extract

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

type poolQuestionView struct {
	ID                 string                          `json:"id"`
	OwnerID            string                          `json:"ownerId"`
	PoolStatus         string                          `json:"poolStatus"`
	Readiness          *domainpolicy.QuestionReadiness `json:"readiness,omitempty"`
	Subject            string                          `json:"subject"`
	Kind               string                          `json:"kind"`
	DefaultMaxScore    float64                         `json:"defaultMaxScore"`
	StemLatex          string                          `json:"stemLatex"`
	OptionsJson        []string                        `json:"optionsJson"`
	StructuredOptions  []figures.StructuredOption      `json:"structuredOptions"`
	OptionLayout       string                          `json:"optionLayout"`
	Parts              []figures.QuestionPart          `json:"parts"`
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
	Rubric             json.RawMessage                 `json:"rubric"`
	ContentFingerprint string                          `json:"contentFingerprint"`
	VariantOfID        *string                         `json:"variantOfId"`
	UsageCount         int32                           `json:"usageCount"`
	NormalizedText     string                          `json:"normalizedText"`
	EmbeddingSpace     string                          `json:"embeddingSpace"`
	HasFigureImage     bool                            `json:"hasFigureImage"`
	HasEmbedding       bool                            `json:"hasEmbedding"`
	CreatedAt          string                          `json:"createdAt"`
	UpdatedAt          string                          `json:"updatedAt"`
}

func poolQRowToView(q sqlcgen.UpdateQuestionRedrawFieldsRow) poolQuestionView {
	hasEmb, _ := q.HasEmbedding.(bool)
	hasFig := q.FigureImageKey != nil && strings.TrimSpace(*q.FigureImageKey) != ""
	readiness := figures.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:            q.PoolStatus,
		AnswerSource:          q.AnswerSource,
		StemLatex:             q.StemLatex,
		AnalysisLatex:         q.AnalysisLatex,
		PartsJSON:             q.Parts,
		StructuredOptionsJSON: q.StructuredOptions,
		FigureKind:            q.FigureKind,
		FigureSvg:             derefTrim(q.FigureSvg),
		FigureImageKey:        derefTrim(q.FigureImageKey),
		ReviewedSvgHash:       q.ReviewedSvgHash,
		HasAnswerConflict:     q.HasAnswerConflict,
		MathWitnessStatus:     q.MathWitnessStatus,
		IsPlaceholderStem:     q.IsPlaceholderStem,
	})
	return poolQuestionView{
		ID: q.ID, OwnerID: q.OwnerID, PoolStatus: q.PoolStatus, Readiness: readiness, Subject: q.Subject,
		Kind: q.Kind, DefaultMaxScore: q.DefaultMaxScore, StemLatex: q.StemLatex,
		OptionsJson:       decodeStringSliceJSON(q.OptionsJson),
		StructuredOptions: decodeStructuredOptsJSON(q.StructuredOptions),
		OptionLayout:      q.OptionLayout, Parts: decodePartsJSON(q.Parts),
		AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource,
		FigureKind: q.FigureKind, DiagramSpec: rawJSONOrNil(q.DiagramSpec),
		FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz, FigureCaption: q.FigureCaption,
		FigureImageKey: q.FigureImageKey, FigureMode: q.FigureMode,
		KnowledgePoints: decodeStringSliceJSON(q.KnowledgePoints),
		Rubric:          rawJSONOrEmptyArray(q.Rubric), ContentFingerprint: q.ContentFingerprint,
		VariantOfID: q.VariantOfID, UsageCount: q.UsageCount, NormalizedText: q.NormalizedText,
		EmbeddingSpace: q.EmbeddingSpace, HasFigureImage: hasFig, HasEmbedding: hasEmb,
		CreatedAt: assets.FormatTime(q.CreatedAt), UpdatedAt: assets.FormatTime(q.UpdatedAt),
	}
}

func pqViewFromRow(pq sqlcgen.GetPaperQuestionByIDRow) figures.PaperQuestionView {
	hasEmb, _ := pq.HasEmbedding.(bool)
	hasFig := pq.FigureImageKey != nil && strings.TrimSpace(*pq.FigureImageKey) != ""
	qid := pq.QuestionID
	readiness := figures.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:            pq.PoolStatus,
		AnswerSource:          pq.AnswerSource,
		StemLatex:             pq.StemLatex,
		DisplayNo:             pq.No,
		AnalysisLatex:         pq.AnalysisLatex,
		PartsJSON:             pq.Parts,
		StructuredOptionsJSON: pq.StructuredOptions,
		FigureKind:            pq.FigureKind,
		FigureSvg:             derefTrim(pq.FigureSvg),
		FigureImageKey:        derefTrim(pq.FigureImageKey),
		ReviewedSvgHash:       pq.ReviewedSvgHash,
		HasAnswerConflict:     pq.HasAnswerConflict,
		MathWitnessStatus:     pq.MathWitnessStatus,
		IsPlaceholderStem:     pq.IsPlaceholderStem,
	})
	return figures.PaperQuestionView{
		ID: pq.ID, PaperID: pq.PaperID, OwnerID: pq.OwnerID, QuestionID: &qid,
		OrderIndex: pq.OrderIndex, PoolStatus: pq.PoolStatus, Readiness: readiness, No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore,
		StemLatex: pq.StemLatex, OptionsJson: decodeStringSliceJSON(pq.OptionsJson),
		StructuredOptions: decodeStructuredOptsJSON(pq.StructuredOptions),
		OptionLayout:      pq.OptionLayout, Parts: decodePartsJSON(pq.Parts),
		AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex, AnswerSource: pq.AnswerSource,
		FigureKind: pq.FigureKind, DiagramSpec: rawJSONOrNil(pq.DiagramSpec),
		FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
		FigureImageKey: pq.FigureImageKey, FigureMode: pq.FigureMode,
		KnowledgePoints: decodeStringSliceJSON(pq.KnowledgePoints),
		Rubric:          rawJSONOrEmptyArray(pq.Rubric), NormalizedText: pq.NormalizedText,
		EmbeddingSpace: pq.EmbeddingSpace, HasFigureImage: hasFig, HasEmbedding: hasEmb,
		CreatedAt: assets.FormatTime(pq.CreatedAt), UpdatedAt: assets.FormatTime(pq.UpdatedAt),
	}
}
