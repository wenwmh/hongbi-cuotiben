package grading

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func parseSourceAssets(raw []byte) []SourceAsset {
	if isNullJSON(raw) {
		return []SourceAsset{}
	}
	var out []SourceAsset
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []SourceAsset{}
	}
	return out
}

func parseIntSlice(raw []byte) []int {
	if isNullJSON(raw) {
		return []int{}
	}
	var out []int
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []int{}
	}
	return out
}

func parseStringSlice(raw []byte) []string {
	if isNullJSON(raw) {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseAnswerRegions(raw []byte) []AnswerRegion {
	if isNullJSON(raw) {
		return []AnswerRegion{}
	}
	var out []AnswerRegion
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []AnswerRegion{}
	}
	return out
}

func parseStepScores(raw []byte) []StepScoreItem {
	if isNullJSON(raw) {
		return []StepScoreItem{}
	}
	var out []StepScoreItem
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []StepScoreItem{}
	}
	return out
}

func parseRubricItems(raw []byte) []RubricItem {
	if isNullJSON(raw) {
		return []RubricItem{}
	}
	var out []RubricItem
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []RubricItem{}
	}
	return out
}

func rawJSONOrNull(raw []byte) json.RawMessage {
	if isNullJSON(raw) {
		return json.RawMessage("null")
	}
	return json.RawMessage(raw)
}

func rawJSONOrEmptyArray(raw []byte) json.RawMessage {
	if isNullJSON(raw) {
		return json.RawMessage("[]")
	}
	return json.RawMessage(raw)
}

func toBatchView(b sqlcgen.Batch, maskPaper bool) BatchView {
	pid := b.PaperID
	if maskPaper {
		pid = nil
	}
	return BatchView{
		ID:                 b.ID,
		OwnerID:            b.OwnerID,
		RequestID:          b.RequestID,
		RequestFingerprint: b.RequestFingerprint,
		Title:              b.Title,
		ClassID:            b.ClassID,
		PaperID:            pid,
		ProviderID:         b.ProviderID,
		PromptTemplateID:   b.PromptTemplateID,
		HighRes:            b.HighRes,
		SolveBeforeGrade:   b.SolveBeforeGrade,
		RecheckMode:        b.RecheckMode,
		DraftStandard:      rawJSONOrNull(b.DraftStandard),
		ReferenceText:      b.ReferenceText,
		ReferenceFiles:     parseSourceAssets(b.ReferenceFiles),
		Instructions:       b.Instructions,
		Published:          b.Published,
		ShowAnswers:        b.ShowAnswers,
		AISummary:          rawJSONOrNull(b.AiSummary),
		CreatedAt:          formatTime(b.CreatedAt),
	}
}

func toSubmissionView(s sqlcgen.Submission) SubmissionView {
	return SubmissionView{
		ID:                  s.ID,
		ProcessingToken:     s.ProcessingToken,
		GradingRunID:        s.GradingRunID,
		RenderedPageSetID:   s.RenderedPageSetID,
		SourceRevision:      s.SourceRevision,
		RequestID:           s.RequestID,
		RequestFingerprint:  s.RequestFingerprint,
		BatchID:             s.BatchID,
		StudentID:           s.StudentID,
		DetectedStudentName: optStrPtr(strings.TrimSpace(derefStr(s.DetectedStudentName))),
		Label:               s.Label,
		SourceFiles:         parseSourceAssets(s.SourceFiles),
		PageCount:           int(s.PageCount),
		Status:              s.Status,
		ProgressText:        s.ProgressText,
		Error:               s.Error,
		TotalScore:          s.TotalScore,
		MaxScore:            s.MaxScore,
		NeedsReviewCount:    int(s.NeedsReviewCount),
		ExportKey:           s.ExportKey,
		ExportDetailedKey:   s.ExportDetailedKey,
		AnswerSheetWarning:  s.AnswerSheetWarning,
		CreatedAt:           formatTime(s.CreatedAt),
		UpdatedAt:           formatTime(s.UpdatedAt),
	}
}

func toSubmissionViews(subs []sqlcgen.Submission) []SubmissionView {
	out := make([]SubmissionView, 0, len(subs))
	for _, s := range subs {
		out = append(out, toSubmissionView(s))
	}
	return out
}

func toQuestionResultView(r sqlcgen.QuestionResult) QuestionResultView {
	var regradeOpts json.RawMessage
	if !isNullJSON(r.RegradeOptions) {
		regradeOpts = json.RawMessage(r.RegradeOptions)
	}
	v := QuestionResultView{
		ID:                   r.ID,
		SubmissionID:         r.SubmissionID,
		PaperQuestionID:      r.PaperQuestionID,
		QuestionID:           r.QuestionID,
		PaperItemID:          r.PaperItemID,
		OrderIndex:           int(r.OrderIndex),
		QuestionNo:           r.QuestionNo,
		Page:                 int(r.Page),
		Pages:                parseIntSlice(r.Pages),
		AnchorY:              r.AnchorY,
		SelectedOption:       r.SelectedOption,
		AnswerRegions:        parseAnswerRegions(r.AnswerRegions),
		AnswerSliceKey:       r.AnswerSliceKey,
		PartResults:          rawJSONOrEmptyArray(r.PartResults),
		Verdict:              r.Verdict,
		Score:                r.Score,
		MaxScore:             r.MaxScore,
		Status:               r.Status,
		StudentAnswerLatex:   r.StudentAnswerLatex,
		StudentSteps:         parseStringSlice(r.StudentSteps),
		StepScores:           parseStepScores(r.StepScores),
		StepScoresOverridden: r.StepScoresOverridden,
		ErrorTag:             r.ErrorTag,
		Comment:              r.Comment,
		WrongExcerptLatex:    r.WrongExcerptLatex,
		TeacherOverridden:    r.TeacherOverridden,
		AIMeta:               rawJSONOrNull(r.AiMeta),
		RegradeOptions:       regradeOpts,
		Recheck:              rawJSONOrNull(r.Recheck),
		UpdatedAt:            formatTime(r.UpdatedAt),
	}
	v.applyAudit(recheckAuditState{})
	return v
}

// PaperView mirrors @hongbi/schema paper for promote-paper response.
type PaperView struct {
	ID               string        `json:"id"`
	OwnerID          string        `json:"ownerId"`
	Title            string        `json:"title"`
	Subject          string        `json:"subject"`
	SourceFiles      []SourceAsset `json:"sourceFiles"`
	AnswerFiles      []SourceAsset `json:"answerFiles"`
	PageCount        int           `json:"pageCount"`
	Status           string        `json:"status"`
	ProgressText     string        `json:"progressText"`
	Error            *string       `json:"error"`
	FullLatex        string        `json:"fullLatex"`
	PromptTemplateID *string       `json:"promptTemplateId"`
	SourceKind       string        `json:"sourceKind"`
	CreatedAt        string        `json:"createdAt"`
	UpdatedAt        string        `json:"updatedAt"`
}

func toPaperView(p sqlcgen.Paper, fullLatex string) PaperView {
	return PaperView{
		ID:               p.ID,
		OwnerID:          p.OwnerID,
		Title:            p.Title,
		Subject:          p.Subject,
		SourceFiles:      parseSourceAssets(p.SourceFiles),
		AnswerFiles:      parseSourceAssets(p.AnswerFiles),
		PageCount:        int(p.PageCount),
		Status:           p.Status,
		ProgressText:     p.ProgressText,
		Error:            p.Error,
		FullLatex:        fullLatex,
		PromptTemplateID: p.PromptTemplateID,
		SourceKind:       p.SourceKind,
		CreatedAt:        formatTime(p.CreatedAt),
		UpdatedAt:        formatTime(p.UpdatedAt),
	}
}

// PaperQuestionView strips embedding and mirrors @hongbi/schema paperQuestionView.
type PaperQuestionView struct {
	ID                string          `json:"id"`
	PaperID           string          `json:"paperId"`
	OwnerID           string          `json:"ownerId"`
	QuestionID        *string         `json:"questionId"`
	OrderIndex        int             `json:"orderIndex"`
	No                string          `json:"no"`
	Kind              string          `json:"kind"`
	MaxScore          float64         `json:"maxScore"`
	StemLatex         string          `json:"stemLatex"`
	OptionsJSON       []string        `json:"optionsJson"`
	StructuredOptions json.RawMessage `json:"structuredOptions"`
	OptionLayout      string          `json:"optionLayout"`
	Parts             json.RawMessage `json:"parts"`
	AnswerLatex       string          `json:"answerLatex"`
	AnalysisLatex     string          `json:"analysisLatex"`
	AnswerSource      string          `json:"answerSource"`
	FigureKind        string          `json:"figureKind"`
	DiagramSpec       json.RawMessage `json:"diagramSpec"`
	FigureSVG         *string         `json:"figureSvg"`
	FigureTikz        *string         `json:"figureTikz"`
	FigureCaption     *string         `json:"figureCaption"`
	FigureImageKey    *string         `json:"figureImageKey"`
	FigureMode        string          `json:"figureMode"`
	KnowledgePoints   []string        `json:"knowledgePoints"`
	Rubric            []RubricItem    `json:"rubric"`
	NormalizedText    string          `json:"normalizedText"`
	EmbeddingSpace    string          `json:"embeddingSpace"`
	HasEmbedding      bool            `json:"hasEmbedding"`
	FromPool          bool            `json:"fromPool,omitempty"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
}

func toPaperQuestionView(pq sqlcgen.ListPaperQuestionsByPaperIDRow) PaperQuestionView {
	qid := pq.QuestionID
	return PaperQuestionView{
		ID:                pq.ID,
		PaperID:           pq.PaperID,
		OwnerID:           pq.OwnerID,
		QuestionID:        &qid,
		OrderIndex:        int(pq.OrderIndex),
		No:                pq.No,
		Kind:              pq.Kind,
		MaxScore:          pq.MaxScore,
		StemLatex:         pq.StemLatex,
		OptionsJSON:       parseStringSlice(pq.OptionsJson),
		StructuredOptions: rawJSONOrEmptyArray(pq.StructuredOptions),
		OptionLayout:      pq.OptionLayout,
		Parts:             rawJSONOrEmptyArray(pq.Parts),
		AnswerLatex:       pq.AnswerLatex,
		AnalysisLatex:     pq.AnalysisLatex,
		AnswerSource:      pq.AnswerSource,
		FigureKind:        pq.FigureKind,
		DiagramSpec:       rawJSONOrNull(pq.DiagramSpec),
		FigureSVG:         pq.FigureSvg,
		FigureTikz:        pq.FigureTikz,
		FigureCaption:     pq.FigureCaption,
		FigureImageKey:    pq.FigureImageKey,
		FigureMode:        pq.FigureMode,
		KnowledgePoints:   parseStringSlice(pq.KnowledgePoints),
		Rubric:            parseRubricItems(pq.Rubric),
		NormalizedText:    pq.NormalizedText,
		EmbeddingSpace:    pq.EmbeddingSpace,
		HasEmbedding:      pq.HasEmbedding,
		CreatedAt:         formatTime(pq.CreatedAt),
		UpdatedAt:         formatTime(pq.UpdatedAt),
	}
}

func poolQuestionToPaperQuestionView(
	q sqlcgen.ListQuestionsByIDsAndOwnerRow,
	paperID string,
	orderIndex int,
	no string,
	maxScore float64,
) PaperQuestionView {
	qid := q.ID
	return PaperQuestionView{
		ID:                q.ID,
		PaperID:           paperID,
		OwnerID:           q.OwnerID,
		QuestionID:        &qid,
		OrderIndex:        orderIndex,
		No:                no,
		Kind:              q.Kind,
		MaxScore:          maxScore,
		StemLatex:         q.StemLatex,
		OptionsJSON:       parseStringSlice(q.OptionsJson),
		StructuredOptions: rawJSONOrEmptyArray(q.StructuredOptions),
		OptionLayout:      q.OptionLayout,
		Parts:             rawJSONOrEmptyArray(q.Parts),
		AnswerLatex:       q.AnswerLatex,
		AnalysisLatex:     q.AnalysisLatex,
		AnswerSource:      q.AnswerSource,
		FigureKind:        q.FigureKind,
		DiagramSpec:       rawJSONOrNull(q.DiagramSpec),
		FigureSVG:         q.FigureSvg,
		FigureTikz:        q.FigureTikz,
		FigureCaption:     q.FigureCaption,
		FigureImageKey:    q.FigureImageKey,
		FigureMode:        q.FigureMode,
		KnowledgePoints:   parseStringSlice(q.KnowledgePoints),
		Rubric:            parseRubricItems(q.Rubric),
		NormalizedText:    q.NormalizedText,
		EmbeddingSpace:    q.EmbeddingSpace,
		HasEmbedding:      q.HasEmbedding,
		FromPool:          true,
		CreatedAt:         formatTime(q.CreatedAt),
		UpdatedAt:         formatTime(q.UpdatedAt),
	}
}
