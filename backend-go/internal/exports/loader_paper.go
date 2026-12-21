package exports

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

// LoadedPaper pairs the DB paper metadata with its SSOT-resolved ExportDocument.
type LoadedPaper struct {
	Paper     sqlcgen.GetPaperByIDRow
	Doc       *ExportDocument
	Questions []PaperQuestionJSON
}

// PaperQuestionJSON mirrors the JSON shape returned by GET /api/papers/:id/export?format=json.
type PaperQuestionJSON struct {
	ID                string             `json:"id"`
	PaperID           string             `json:"paperId"`
	OwnerID           string             `json:"ownerId"`
	QuestionID        *string            `json:"questionId"`
	OrderIndex        int32              `json:"orderIndex"`
	No                string             `json:"no"`
	Kind              string             `json:"kind"`
	MaxScore          float64            `json:"maxScore"`
	StemLatex         string             `json:"stemLatex"`
	OptionsJSON       []string           `json:"optionsJson"`
	StructuredOptions []StructuredOption `json:"structuredOptions"`
	OptionLayout      string             `json:"optionLayout"`
	Parts             []QuestionPart     `json:"parts"`
	AnswerLatex       string             `json:"answerLatex"`
	AnalysisLatex     string             `json:"analysisLatex"`
	AnswerSource      string             `json:"answerSource"`
	FigureKind        string             `json:"figureKind"`
	DiagramSpec       json.RawMessage    `json:"diagramSpec"`
	FigureSVG         *string            `json:"figureSvg"`
	FigureTikZ        *string            `json:"figureTikz"`
	FigureCaption     *string            `json:"figureCaption"`
	FigureImageKey    *string            `json:"figureImageKey"`
	FigureMode        string             `json:"figureMode"`
	KnowledgePoints   []string           `json:"knowledgePoints"`
	Rubric            []RubricItem       `json:"rubric"`
	CreatedAt         string             `json:"createdAt"`
	UpdatedAt         string             `json:"updatedAt"`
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

// LoadPaperDocument reads a paper preferring SSOT (paper_items JOIN questions)
// and falling back seamlessly to paper_questions for legacy papers.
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
	}

	var jsonQs []PaperQuestionJSON
	if len(ssotRows) > 0 {
		doc.Questions = make([]ExportQuestion, 0, len(ssotRows))
		jsonQs = make([]PaperQuestionJSON, 0, len(ssotRows))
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
				Parts:             nonNilSlice(parts),
				AnswerLatex:       row.AnswerLatex,
				AnalysisLatex:     row.AnalysisLatex,
				AnswerSource:      row.AnswerSource,
				FigureKind:        row.FigureKind,
				HasDiagramSpec:    isNonNullJSON(row.DiagramSpec),
				FigureSVG:         ptrStr(row.FigureSvg),
				FigureTikZ:        ptrStr(row.FigureTikz),
				FigureCaption:     ptrStr(row.FigureCaption),
				FigureImageKey:    ptrStr(row.FigureImageKey),
				FigureMode:        row.FigureMode,
				KnowledgePoints:   kps,
				Rubric:            nonNilSlice(rubric),
			}
			doc.TotalScore += eq.MaxScore
			doc.Questions = append(doc.Questions, eq)
			jsonQs = append(jsonQs, PaperQuestionJSON{
				ID: row.ItemID, PaperID: row.PaperID, OwnerID: row.OwnerID, QuestionID: &qid,
				OrderIndex: row.OrderIndex, No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
				StemLatex: row.StemLatex, OptionsJSON: optsJSON, StructuredOptions: sOpts,
				OptionLayout: row.OptionLayout, Parts: nonNilSlice(parts),
				AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource,
				FigureKind: row.FigureKind, DiagramSpec: nullableRawJSON(row.DiagramSpec),
				FigureSVG: row.FigureSvg, FigureTikZ: row.FigureTikz, FigureCaption: row.FigureCaption,
				FigureImageKey: row.FigureImageKey, FigureMode: row.FigureMode,
				KnowledgePoints: kps, Rubric: nonNilSlice(rubric),
				CreatedAt: formatISO(row.CreatedAt), UpdatedAt: formatISO(row.UpdatedAt),
			})
		}
	} else {
		legacyRows, err := q.ListPaperQuestionsByPaperID(ctx, paper.ID)
		if err != nil {
			return nil, err
		}
		doc.Questions = make([]ExportQuestion, 0, len(legacyRows))
		jsonQs = make([]PaperQuestionJSON, 0, len(legacyRows))
		for _, row := range legacyRows {
			parts := normalizePartsSlices(DecodeJSON[[]QuestionPart](row.Parts))
			optsJSON := nonNilSlice(DecodeJSON[[]string](row.OptionsJson))
			sOpts := nonNilSlice(DecodeJSON[[]StructuredOption](row.StructuredOptions))
			kps := nonNilSlice(DecodeJSON[[]string](row.KnowledgePoints))
			rubric := nonNilSlice(DecodeJSON[[]RubricItem](row.Rubric))
			eq := ExportQuestion{
				Key:               row.ID,
				ID:                row.ID,
				QuestionID:        ptrStr(row.QuestionID),
				No:                row.No,
				OrderIndex:        row.OrderIndex,
				Kind:              row.Kind,
				MaxScore:          row.MaxScore,
				StemLatex:         row.StemLatex,
				OptionsJSON:       optsJSON,
				StructuredOptions: sOpts,
				OptionLayout:      row.OptionLayout,
				Parts:             parts,
				AnswerLatex:       row.AnswerLatex,
				AnalysisLatex:     row.AnalysisLatex,
				AnswerSource:      row.AnswerSource,
				FigureKind:        row.FigureKind,
				HasDiagramSpec:    isNonNullJSON(row.DiagramSpec),
				FigureSVG:         ptrStr(row.FigureSvg),
				FigureTikZ:        ptrStr(row.FigureTikz),
				FigureCaption:     ptrStr(row.FigureCaption),
				FigureImageKey:    ptrStr(row.FigureImageKey),
				FigureMode:        row.FigureMode,
				KnowledgePoints:   kps,
				Rubric:            rubric,
			}
			doc.TotalScore += eq.MaxScore
			doc.Questions = append(doc.Questions, eq)
			jsonQs = append(jsonQs, PaperQuestionJSON{
				ID: row.ID, PaperID: row.PaperID, OwnerID: row.OwnerID, QuestionID: row.QuestionID,
				OrderIndex: row.OrderIndex, No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
				StemLatex: row.StemLatex, OptionsJSON: optsJSON, StructuredOptions: sOpts,
				OptionLayout: row.OptionLayout, Parts: parts,
				AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource,
				FigureKind: row.FigureKind, DiagramSpec: nullableRawJSON(row.DiagramSpec),
				FigureSVG: row.FigureSvg, FigureTikZ: row.FigureTikz, FigureCaption: row.FigureCaption,
				FigureImageKey: row.FigureImageKey, FigureMode: row.FigureMode,
				KnowledgePoints: kps, Rubric: rubric,
				CreatedAt: formatISO(row.CreatedAt), UpdatedAt: formatISO(row.UpdatedAt),
			})
		}
	}

	return &LoadedPaper{Paper: paper, Doc: doc, Questions: jsonQs}, nil
}

// BuildPaperExportJSON constructs the JSON export payload, strictly stripping answers
// and regenerating fullLatex without answers when showAnswers is false.
func BuildPaperExportJSON(lp *LoadedPaper, showAnswers bool) PaperExportJSON {
	qs := make([]PaperQuestionJSON, len(lp.Questions))
	copy(qs, lp.Questions)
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
