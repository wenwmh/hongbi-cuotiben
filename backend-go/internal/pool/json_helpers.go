package pool

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
)

func parseStringSliceJSON(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseStructuredOptionsJSON(raw []byte) []StructuredOption {
	if len(raw) == 0 {
		return []StructuredOption{}
	}
	var out []StructuredOption
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []StructuredOption{}
	}
	return out
}

func parseRubricJSON(raw []byte) []RubricItem {
	if len(raw) == 0 {
		return []RubricItem{}
	}
	var out []RubricItem
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []RubricItem{}
	}
	return out
}

func parsePartsJSON(raw []byte) []QuestionPart {
	if len(raw) == 0 {
		return []QuestionPart{}
	}
	var out []QuestionPart
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []QuestionPart{}
	}
	for i := range out {
		if !validQuestionKind(out[i].Kind) {
			out[i].Kind = "written"
		}
		if out[i].StructuredOptions == nil {
			out[i].StructuredOptions = []StructuredOption{}
		}
		if strings.TrimSpace(out[i].OptionLayout) == "" {
			out[i].OptionLayout = "auto"
		}
		if out[i].Rubric == nil {
			out[i].Rubric = []RubricItem{}
		}
	}
	return out
}

func parsePartScoresOverrideJSON(raw []byte) map[string]float64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var out map[string]float64
	if err := json.Unmarshal(trimmed, &out); err != nil || len(out) == 0 {
		return nil
	}
	return out
}

func marshalJSONNoEscapeHTML(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func marshalJSONArray(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil || bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return []byte("[]")
	}
	return b
}

func marshalOptionalJSON(v any) []byte {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil || bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return nil
	}
	return b
}

func normalizeDiagramSpecRaw(raw []byte) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage("null")
	}
	return append(json.RawMessage(nil), trimmed...)
}

type poolQuestionRowFields struct {
	ID                 string
	OwnerID            string
	PoolStatus         string
	Subject            string
	Kind               string
	DefaultMaxScore    float64
	StemLatex          string
	OptionsJson        []byte
	StructuredOptions  []byte
	OptionLayout       string
	Parts              []byte
	AnswerLatex        string
	AnalysisLatex      string
	AnswerSource       string
	FigureKind         string
	DiagramSpec        []byte
	FigureSvg          *string
	FigureTikz         *string
	FigureCaption      *string
	FigureImageKey     *string
	FigureMode         string
	KnowledgePoints    []byte
	Rubric             []byte
	ContentFingerprint string
	VariantOfID        *string
	UsageCount         int32
	NormalizedText     string
	HasEmbedding       bool
	EmbeddingSpace     string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

func buildPoolQuestionView(r poolQuestionRowFields, liveUsage int, hasLiveUsage bool) PoolQuestionView {
	usage := int(r.UsageCount)
	if hasLiveUsage {
		usage = liveUsage
	}
	return PoolQuestionView{
		ID:                 r.ID,
		OwnerID:            r.OwnerID,
		PoolStatus:         r.PoolStatus,
		Subject:            r.Subject,
		Kind:               r.Kind,
		DefaultMaxScore:    r.DefaultMaxScore,
		StemLatex:          r.StemLatex,
		OptionsJson:        parseStringSliceJSON(r.OptionsJson),
		StructuredOptions:  parseStructuredOptionsJSON(r.StructuredOptions),
		OptionLayout:       r.OptionLayout,
		Parts:              parsePartsJSON(r.Parts),
		AnswerLatex:        r.AnswerLatex,
		AnalysisLatex:      r.AnalysisLatex,
		AnswerSource:       r.AnswerSource,
		FigureKind:         r.FigureKind,
		DiagramSpec:        normalizeDiagramSpecRaw(r.DiagramSpec),
		FigureSvg:          r.FigureSvg,
		FigureTikz:         r.FigureTikz,
		FigureCaption:      r.FigureCaption,
		FigureImageKey:     r.FigureImageKey,
		FigureMode:         r.FigureMode,
		KnowledgePoints:    parseStringSliceJSON(r.KnowledgePoints),
		Rubric:             parseRubricJSON(r.Rubric),
		ContentFingerprint: r.ContentFingerprint,
		VariantOfID:        r.VariantOfID,
		UsageCount:         usage,
		NormalizedText:     r.NormalizedText,
		EmbeddingSpace:     r.EmbeddingSpace,
		HasEmbedding:       r.HasEmbedding || r.EmbeddingSpace != "",
		CreatedAt:          formatTime(r.CreatedAt),
		UpdatedAt:          formatTime(r.UpdatedAt),
	}
}
