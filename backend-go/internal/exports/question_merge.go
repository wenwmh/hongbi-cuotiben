package exports

import (
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func checkOwner(actor httpx.Actor, ownerID string) error {
	if actor.Role == "admin" || actor.ID == ownerID {
		return nil
	}
	return httpx.ErrForbidden("没有权限")
}

func sanitizePartsAnswers(parts []QuestionPart, includeAnswers, includeAnalysis bool) []QuestionPart {
	if includeAnswers && includeAnalysis {
		return parts
	}
	out := make([]QuestionPart, len(parts))
	for i, p := range parts {
		if !includeAnswers {
			p.AnswerLatex = ""
			p.AnalysisLatex = ""
			p.Rubric = []RubricItem{}
		} else if !includeAnalysis {
			p.AnalysisLatex = ""
		}
		out[i] = p
	}
	return out
}

func matchingPaperSlot(questionID string, slot *sqlcgen.ListPaperQuestionsByIDsRow) *sqlcgen.ListPaperQuestionsByIDsRow {
	if slot == nil {
		return nil
	}
	if questionID != "" && ptrStr(slot.QuestionID) != questionID {
		return nil
	}
	return slot
}

func isAutoDraftPaperRow(sourceKind string, sourceFiles []byte) bool {
	if sourceKind != "draft" {
		return false
	}
	files := DecodeJSON[[]any](sourceFiles)
	return len(files) == 0
}

func buildQuestionFromSources(
	key, no string,
	orderIdx int32,
	pq *sqlcgen.ListPaperQuestionsByIDsRow,
	pool *sqlcgen.ListQuestionsByIDsRow,
	mStem, mAna, mSVG, mImgKey, mFigMode string,
	dq *DraftStandardQuestion,
	fallbackScore float64,
	includeAnswers, includeAnalysis bool,
) ExportQuestion {
	eq := ExportQuestion{
		Key:          key,
		ID:           key,
		No:           no,
		OrderIndex:   orderIdx,
		Kind:         "written",
		MaxScore:     fallbackScore,
		OptionLayout: "auto",
		AnswerSource: "none",
		FigureKind:   "none",
		FigureMode:   "auto",
	}
	if pq != nil {
		eq.Kind = pq.Kind
		eq.MaxScore = pq.MaxScore
		eq.StemLatex = strings.TrimSpace(pq.StemLatex)
		eq.OptionsJSON = DecodeJSON[[]string](pq.OptionsJson)
		eq.StructuredOptions = DecodeJSON[[]StructuredOption](pq.StructuredOptions)
		eq.OptionLayout = pq.OptionLayout
		eq.Parts = DecodeJSON[[]QuestionPart](pq.Parts)
		eq.AnswerLatex = strings.TrimSpace(pq.AnswerLatex)
		eq.AnalysisLatex = strings.TrimSpace(pq.AnalysisLatex)
		eq.AnswerSource = pq.AnswerSource
		eq.FigureKind = pq.FigureKind
		eq.HasDiagramSpec = isNonNullJSON(pq.DiagramSpec)
		eq.FigureSVG = ptrStr(pq.FigureSvg)
		eq.FigureTikZ = ptrStr(pq.FigureTikz)
		eq.FigureCaption = ptrStr(pq.FigureCaption)
		eq.FigureImageKey = ptrStr(pq.FigureImageKey)
		eq.FigureMode = pq.FigureMode
		eq.KnowledgePoints = DecodeJSON[[]string](pq.KnowledgePoints)
		eq.Rubric = DecodeJSON[[]RubricItem](pq.Rubric)
	}
	if pool != nil {
		if pq == nil {
			eq.Kind = pool.Kind
			eq.MaxScore = pool.DefaultMaxScore
		}
		if eq.StemLatex == "" {
			eq.StemLatex = strings.TrimSpace(pool.StemLatex)
		}
		if len(eq.OptionsJSON) == 0 {
			eq.OptionsJSON = DecodeJSON[[]string](pool.OptionsJson)
		}
		if len(eq.StructuredOptions) == 0 {
			eq.StructuredOptions = DecodeJSON[[]StructuredOption](pool.StructuredOptions)
		}
		if eq.OptionLayout == "auto" && pool.OptionLayout != "auto" {
			eq.OptionLayout = pool.OptionLayout
		}
		if len(eq.Parts) == 0 {
			eq.Parts = DecodeJSON[[]QuestionPart](pool.Parts)
		}
		if eq.AnswerLatex == "" {
			eq.AnswerLatex = strings.TrimSpace(pool.AnswerLatex)
		}
		if eq.AnalysisLatex == "" {
			eq.AnalysisLatex = strings.TrimSpace(pool.AnalysisLatex)
		}
		if eq.AnswerSource == "none" {
			eq.AnswerSource = pool.AnswerSource
		}
		if eq.FigureKind == "none" {
			eq.FigureKind = pool.FigureKind
		}
		if !eq.HasDiagramSpec {
			eq.HasDiagramSpec = isNonNullJSON(pool.DiagramSpec)
		}
		if eq.FigureSVG == "" {
			eq.FigureSVG = ptrStr(pool.FigureSvg)
		}
		if eq.FigureTikZ == "" {
			eq.FigureTikZ = ptrStr(pool.FigureTikz)
		}
		if eq.FigureCaption == "" {
			eq.FigureCaption = ptrStr(pool.FigureCaption)
		}
		if eq.FigureImageKey == "" {
			eq.FigureImageKey = ptrStr(pool.FigureImageKey)
		}
		if eq.FigureMode == "auto" && pool.FigureMode != "auto" {
			eq.FigureMode = pool.FigureMode
		}
		if len(eq.KnowledgePoints) == 0 {
			eq.KnowledgePoints = DecodeJSON[[]string](pool.KnowledgePoints)
		}
		if len(eq.Rubric) == 0 {
			eq.Rubric = DecodeJSON[[]RubricItem](pool.Rubric)
		}
	}
	if eq.StemLatex == "" {
		eq.StemLatex = strings.TrimSpace(mStem)
	}
	if eq.StemLatex == "" && dq != nil {
		eq.StemLatex = strings.TrimSpace(dq.StemLatex)
	}
	if eq.AnswerLatex == "" && dq != nil {
		eq.AnswerLatex = strings.TrimSpace(dq.AnswerLatex)
	}
	if eq.AnalysisLatex == "" {
		eq.AnalysisLatex = strings.TrimSpace(mAna)
	}
	if eq.AnalysisLatex == "" && dq != nil {
		eq.AnalysisLatex = strings.TrimSpace(dq.AnalysisLatex)
	}
	if eq.FigureSVG == "" {
		eq.FigureSVG = mSVG
	}
	if eq.FigureImageKey == "" {
		eq.FigureImageKey = mImgKey
	}
	if mFigMode != "" && mFigMode != "auto" {
		eq.FigureMode = mFigMode
	}
	if len(eq.Rubric) == 0 && dq != nil {
		eq.Rubric = dq.Rubric
	}

	eq.Parts = sanitizePartsAnswers(eq.Parts, includeAnswers, includeAnalysis)
	if !includeAnswers {
		eq.AnswerLatex = ""
		eq.AnalysisLatex = ""
		eq.AnswerSource = "none"
		eq.Rubric = nil
	} else if !includeAnalysis {
		eq.AnalysisLatex = ""
	}
	return eq
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
