package exports

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

// LoadedPaper pairs the DB paper metadata with its SSOT-resolved ExportDocument.
type LoadedPaper struct {
	Paper     sqlcgen.Paper
	Doc       *ExportDocument
	Questions []PaperQuestionJSON
}

// PaperQuestionJSON mirrors the JSON shape returned by GET /api/papers/:id/export?format=json.
type PaperQuestionJSON struct {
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
	OptionsJSON       []string                        `json:"optionsJson"`
	StructuredOptions []StructuredOption              `json:"structuredOptions"`
	OptionLayout      string                          `json:"optionLayout"`
	Parts             []QuestionPart                  `json:"parts"`
	AnswerLatex       string                          `json:"answerLatex"`
	AnalysisLatex     string                          `json:"analysisLatex"`
	AnswerSource      string                          `json:"answerSource"`
	FigureKind        string                          `json:"figureKind"`
	DiagramSpec       json.RawMessage                 `json:"diagramSpec"`
	FigureSVG         *string                         `json:"figureSvg"`
	FigureTikZ        *string                         `json:"figureTikz"`
	FigureCaption     *string                         `json:"figureCaption"`
	FigureImageKey    *string                         `json:"figureImageKey"`
	FigureMode        string                          `json:"figureMode"`
	KnowledgePoints   []string                        `json:"knowledgePoints"`
	Rubric            []RubricItem                    `json:"rubric"`
	CreatedAt         string                          `json:"createdAt"`
	UpdatedAt         string                          `json:"updatedAt"`
}

// PaperExportJSON mirrors GET /api/papers/:id/export?format=json.
type PaperExportJSON struct {
	ID               string              `json:"id"`
	OwnerID          string              `json:"ownerId"`
	Title            string              `json:"title"`
	Subject          string              `json:"subject"`
	SourceFiles      json.RawMessage     `json:"sourceFiles"`
	AnswerFiles      json.RawMessage     `json:"answerFiles"`
	PageCount        int32               `json:"pageCount"`
	Status           string              `json:"status"`
	ProgressText     string              `json:"progressText"`
	Error            *string             `json:"error"`
	FullLatex        string              `json:"fullLatex"`
	PromptTemplateID *string             `json:"promptTemplateId"`
	SourceKind       string              `json:"sourceKind"`
	CreatedAt        string              `json:"createdAt"`
	UpdatedAt        string              `json:"updatedAt"`
	Questions        []PaperQuestionJSON `json:"questions"`
}

// LoadPaperDocument reads a paper from canonical SSOT tables (paper_items JOIN questions).
func LoadPaperDocument(ctx context.Context, q *sqlcgen.Queries, paperID string) (*LoadedPaper, error) {
	paper, err := q.GetPaperByID(ctx, paperID)
	if err != nil {
		return nil, err
	}

	ssotRows, err := q.ListPaperItemsWithQuestions(ctx, paper.ID)
	if err != nil {
		return nil, err
	}

	doc := &ExportDocument{
		Title:          paper.Title,
		Subject:        paper.Subject,
		IncludePartPts: true,
		Questions:      make([]ExportQuestion, 0, len(ssotRows)),
	}
	jsonQs := make([]PaperQuestionJSON, 0, len(ssotRows))
	for _, row := range ssotRows {
		parts := normalizePartsSlices(applyPartScoresOverride(
			DecodeJSON[[]QuestionPart](row.Parts),
			DecodeJSON[map[string]float64](row.PartScoresOverride),
		))
		rubric := DecodeJSON[[]RubricItem](row.Rubric)
		if isNonNullJSON(row.RubricOverride) {
			rubric = DecodeJSON[[]RubricItem](row.RubricOverride)
		}
		optsJSON := nonNilSlice(DecodeJSON[[]string](row.OptionsJson))
		sOpts := nonNilSlice(DecodeJSON[[]StructuredOption](row.StructuredOptions))
		kps := nonNilSlice(DecodeJSON[[]string](row.KnowledgePoints))
		qid := row.QuestionID
		ansLatex := row.AnswerLatex
		anaLatex := row.AnalysisLatex
		ansSrc := row.AnswerSource
		cleanParts := nonNilSlice(parts)
		cleanRubric := nonNilSlice(rubric)
		if domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
			PoolStatus:        row.PoolStatus,
			AnswerSource:      row.AnswerSource,
			HasAnswerConflict: row.HasAnswerConflict,
			MathWitnessStatus: row.MathWitnessStatus,
			IsPlaceholderStem: row.IsPlaceholderStem,
			AnalysisLatex:     row.AnalysisLatex,
			PartsJSON:         row.Parts,
		}) || hasUnresolvedExportPartsWarning(cleanParts) {
			ansLatex = ""
			anaLatex = ""
			ansSrc = "none"
			cleanRubric = []RubricItem{}
			cleanParts = nonNilSlice(sanitizePartsAnswers(cleanParts, false, false))
		}
		eq := ExportQuestion{
			Key:               row.ItemID,
			ID:                row.ItemID,
			QuestionID:        row.QuestionID,
			No:                row.No,
			OrderIndex:        row.OrderIndex,
			Kind:              row.Kind,
			MaxScore:          row.MaxScore,
			StemLatex:         row.StemLatex,
			OptionsJSON:       optsJSON,
			StructuredOptions: sOpts,
			OptionLayout:      row.OptionLayout,
			Parts:             cleanParts,
			AnswerLatex:       ansLatex,
			AnalysisLatex:     anaLatex,
			AnswerSource:      ansSrc,
			FigureKind:        row.FigureKind,
			HasDiagramSpec:    isNonNullJSON(row.DiagramSpec),
			FigureSVG:         ptrStr(row.FigureSvg),
			FigureTikZ:        ptrStr(row.FigureTikz),
			FigureCaption:     ptrStr(row.FigureCaption),
			FigureImageKey:    ptrStr(row.FigureImageKey),
			FigureMode:        row.FigureMode,
			KnowledgePoints:   kps,
			Rubric:            cleanRubric,
		}
		eq.ApplyPoolStatus(row.PoolStatus)
		doc.TotalScore += eq.MaxScore
		doc.Questions = append(doc.Questions, eq)
		var srcPage *int
		if row.SourcePage != nil && *row.SourcePage >= 1 {
			sp := int(*row.SourcePage)
			srcPage = &sp
		}
		readiness := domainpolicy.ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
			PoolStatus:            row.PoolStatus,
			AnswerSource:          row.AnswerSource,
			StemLatex:             row.StemLatex,
			DisplayNo:             row.No,
			AnalysisLatex:         row.AnalysisLatex,
			PartsJSON:             row.Parts,
			StructuredOptionsJSON: row.StructuredOptions,
			FigureKind:            row.FigureKind,
			FigureSvg:             ptrStr(row.FigureSvg),
			FigureImageKey:        ptrStr(row.FigureImageKey),
			ReviewedSvgHash:       row.ReviewedSvgHash,
			FigureProblem:         eq.vectorProblem(),
			HasAnswerConflict:     row.HasAnswerConflict,
			MathWitnessStatus:     row.MathWitnessStatus,
			IsPlaceholderStem:     row.IsPlaceholderStem,
		})
		for bi := range readiness.Blockers {
			msg := strings.ReplaceAll(readiness.Blockers[bi].Message, "冲突待核", "答案分歧")
			msg = strings.ReplaceAll(msg, "未经数值沙箱验证", "待沙箱复算")
			msg = strings.ReplaceAll(msg, "未经沙箱验证", "待沙箱复算")
			readiness.Blockers[bi].Message = msg
		}
		jsonQs = append(jsonQs, PaperQuestionJSON{
			ID: row.ItemID, PaperID: row.PaperID, OwnerID: row.OwnerID, QuestionID: &qid,
			OrderIndex: row.OrderIndex, SourcePage: srcPage, PoolStatus: row.PoolStatus, Readiness: &readiness,
			No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
			StemLatex: row.StemLatex, OptionsJSON: optsJSON, StructuredOptions: sOpts,
			OptionLayout: row.OptionLayout, Parts: cleanParts,
			AnswerLatex: ansLatex, AnalysisLatex: anaLatex, AnswerSource: ansSrc,
			FigureKind: row.FigureKind, DiagramSpec: nullableRawJSON(row.DiagramSpec),
			FigureSVG: row.FigureSvg, FigureTikZ: row.FigureTikz, FigureCaption: row.FigureCaption,
			FigureImageKey: row.FigureImageKey, FigureMode: row.FigureMode,
			KnowledgePoints: kps, Rubric: cleanRubric,
			CreatedAt: formatISO(row.CreatedAt), UpdatedAt: formatISO(row.UpdatedAt),
		})
	}

	return &LoadedPaper{Paper: paper, Doc: doc, Questions: jsonQs}, nil
}

func exportVector(svg *string) *string {
	if clean := SanitizeSVG(ptrStr(svg)); clean != "" {
		return &clean
	}
	return nil
}

func vectorOptions(options []StructuredOption) []StructuredOption {
	out := append([]StructuredOption{}, options...)
	for i := range out {
		out[i].FigureImageKey = nil
		out[i].FigureSVG = exportVector(out[i].FigureSVG)
	}
	return out
}

// BuildPaperExportJSON constructs the JSON export payload, strictly stripping answers
// and regenerating fullLatex without answers when showAnswers is false.
func BuildPaperExportJSON(lp *LoadedPaper, showAnswers bool) PaperExportJSON {
	qs := make([]PaperQuestionJSON, len(lp.Questions))
	copy(qs, lp.Questions)
	for i := range qs {
		q := &qs[i]
		vectorOnly := IsMathVectorKind(q.FigureKind)
		if vectorOnly {
			q.FigureImageKey, q.FigureMode = nil, "svg"
			q.FigureSVG = exportVector(q.FigureSVG)
			q.StructuredOptions = vectorOptions(q.StructuredOptions)
		}
		q.Parts = append([]QuestionPart{}, q.Parts...)
		for j := range q.Parts {
			if !vectorOnly && !IsMathVectorKind(q.Parts[j].FigureKind) {
				continue
			}
			q.Parts[j].FigureImageKey = nil
			q.Parts[j].FigureSVG = exportVector(q.Parts[j].FigureSVG)
			q.Parts[j].StructuredOptions = vectorOptions(q.Parts[j].StructuredOptions)
		}
	}
	if !showAnswers {
		for i := range qs {
			qs[i].AnswerLatex = ""
			qs[i].AnalysisLatex = ""
			qs[i].AnswerSource = "none"
			qs[i].Rubric = []RubricItem{}
			parts := make([]QuestionPart, len(qs[i].Parts))
			for j, p := range qs[i].Parts {
				p.AnswerLatex = ""
				p.AnalysisLatex = ""
				p.Rubric = []RubricItem{}
				parts[j] = p
			}
			qs[i].Parts = parts
		}
	}
	var fullTex bytes.Buffer
	_ = EmitLaTeX(&fullTex, lp.Doc, RenderOptions{
		ShowAnswers:     showAnswers,
		IncludeAnalysis: showAnswers,
	})
	answerFiles := nonEmptyArrayJSON(lp.Paper.AnswerFiles)
	if !showAnswers {
		answerFiles = json.RawMessage("[]")
	}
	return PaperExportJSON{
		ID:               lp.Paper.ID,
		OwnerID:          lp.Paper.OwnerID,
		Title:            lp.Paper.Title,
		Subject:          lp.Paper.Subject,
		SourceFiles:      nonEmptyArrayJSON(lp.Paper.SourceFiles),
		AnswerFiles:      answerFiles,
		PageCount:        lp.Paper.PageCount,
		Status:           lp.Paper.Status,
		ProgressText:     lp.Paper.ProgressText,
		Error:            lp.Paper.Error,
		FullLatex:        fullTex.String(),
		PromptTemplateID: lp.Paper.PromptTemplateID,
		SourceKind:       lp.Paper.SourceKind,
		CreatedAt:        formatISO(lp.Paper.CreatedAt),
		UpdatedAt:        formatISO(lp.Paper.UpdatedAt),
		Questions:        qs,
	}
}

func applyPartScoresOverride(parts []QuestionPart, overrides map[string]float64) []QuestionPart {
	if len(parts) == 0 || len(overrides) == 0 {
		return parts
	}
	out := make([]QuestionPart, len(parts))
	for i, p := range parts {
		if sc, ok := overrides[p.ID]; ok && !math.IsNaN(sc) && sc >= 0 {
			p.MaxScore = sc
		}
		out[i] = p
	}
	return out
}

func isNonNullJSON(raw []byte) bool {
	s := strings.TrimSpace(string(raw))
	return s != "" && s != "null"
}

func nullableRawJSON(raw []byte) json.RawMessage {
	if !isNonNullJSON(raw) {
		return json.RawMessage("null")
	}
	return json.RawMessage(raw)
}

func nonEmptyArrayJSON(raw []byte) json.RawMessage {
	if !isNonNullJSON(raw) {
		return json.RawMessage("[]")
	}
	return json.RawMessage(raw)
}

func normalizePartsSlices(parts []QuestionPart) []QuestionPart {
	if parts == nil {
		return []QuestionPart{}
	}
	out := make([]QuestionPart, len(parts))
	for i, p := range parts {
		p.StructuredOptions = nonNilSlice(p.StructuredOptions)
		p.Rubric = nonNilSlice(p.Rubric)
		out[i] = p
	}
	return out
}

func nonNilSlice[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

func formatISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
