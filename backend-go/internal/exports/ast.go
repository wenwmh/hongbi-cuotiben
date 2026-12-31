package exports

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"golang.org/x/text/unicode/norm"
)

// ExportDocument is the single canonical immutable AST consumed by all three
// thin renderers (LaTeX, Markdown, Printable HTML) and the streaming ZIP packer.
type ExportDocument struct {
	verifyAccess   func() error
	Title          string
	Subtitle       string
	Subject        string
	TotalScore     float64
	IncludePartPts bool
	GeneratedDate  string
	HeaderMeta     []HeaderMetaItem
	Questions      []ExportQuestion
}

// HeaderMetaItem holds optional key-value metadata shown in Printable HTML headers.
type HeaderMetaItem struct {
	Label string
	Value string
}

// ExportQuestion represents one normalized question in ExportDocument.
type ExportQuestion struct {
	Key               string
	ID                string
	QuestionID        string
	No                string
	OrderIndex        int32
	Kind              string // choice | boolean | fill | written
	MaxScore          float64
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions []StructuredOption
	OptionLayout      string // auto | inline-4 | grid-2 | list | in_stem_figure
	Parts             []QuestionPart
	IncludePartPts    bool
	AnswerLatex       string
	AnalysisLatex     string
	AnswerSource      string
	FigurePending     bool
	FigureKind        string // none | geometry | function_plot | chart | circuit | illustration
	HasDiagramSpec    bool
	FigureSVG         string
	FigureTikZ        string
	FigureCaption     string
	FigureImageKey    string
	FigureMode        string // auto | image | svg
	KnowledgePoints   []string
	Rubric            []RubricItem
	StudentRecord     *StudentWrongRecord
}

// StudentWrongRecord holds optional per-student wrong answer / grading feedback
// attached to a mistake worksheet question.
type StudentWrongRecord struct {
	Page               int32
	Verdict            string
	Score              *float64
	MaxScore           float64
	ErrorTag           string
	StudentAnswerLatex string
	StudentSteps       []string
	Comment            string
	StepScores         []StepScore
}

// StructuredOption mirrors packages/schema StructuredOption JSONB items.
type StructuredOption struct {
	Key            string  `json:"key"`
	ContentLatex   string  `json:"contentLatex"`
	FigureSVG      *string `json:"figureSvg"`
	FigureImageKey *string `json:"figureImageKey"`
	FigureTikZ     *string `json:"figureTikz,omitempty"`
}

// QuestionPart mirrors packages/schema QuestionPart JSONB items.
type QuestionPart struct {
	OptionsJSON       []string           `json:"optionsJson,omitempty"`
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
	FigureSVG         *string            `json:"figureSvg"`
	FigureImageKey    *string            `json:"figureImageKey"`
	FigureTikZ        *string            `json:"figureTikz,omitempty"`
}

type RubricItem = history.RubricItem

// StepScore mirrors packages/schema StepScoreItem JSONB items.
type StepScore struct {
	StepID   string  `json:"stepId,omitempty"`
	Step     string  `json:"step"`
	Score    float64 `json:"score"`
	MaxScore float64 `json:"maxScore"`
	Note     string  `json:"note"`
}

// DraftStandard mirrors batches.draft_standard JSONB.
type DraftStandard struct {
	Status    string                  `json:"status"`
	Questions []DraftStandardQuestion `json:"questions"`
}

// DraftStandardQuestion mirrors DraftStandardQuestion JSONB.
type DraftStandardQuestion struct {
	No            string       `json:"no"`
	StemLatex     string       `json:"stemLatex"`
	AnswerLatex   string       `json:"answerLatex"`
	AnalysisLatex string       `json:"analysisLatex"`
	Rubric        []RubricItem `json:"rubric"`
}

// RenderOptions controls rendering across LaTeX, Markdown, and Printable HTML.
type RenderOptions struct {
	ShowAnswers         bool
	IncludeAnalysis     bool
	IncludeAnswerSpace  bool
	IncludeStudentWrong bool
	IncludeGraphicx     bool
	Plan                *AssetPlan
}

var (
	reNormNoTrim      = regexp.MustCompile(`^[\s第]+|[\s题]+$`)
	reSingleOptKey    = regexp.MustCompile(`^[A-Ha-h]$`)
	reQuestionHeading = regexp.MustCompile(`^第.+题$`)
	reSortToken       = regexp.MustCompile(`\d+|[一二三四五六七八九十]+|[ivxIVX]+|[a-zA-Z]+`)
)

var (
	cnNums = map[string]int{
		"一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
		"六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
	}
	romanNums = map[string]int{
		"i": 1, "ii": 2, "iii": 3, "iv": 4, "v": 5,
		"vi": 6, "vii": 7, "viii": 8, "ix": 9, "x": 10,
	}
)

// NormalizeQuestionNo normalizes a question number for comparison and lookup.
func NormalizeQuestionNo(raw string) string {
	var b strings.Builder
	for _, ch := range strings.TrimSpace(raw) {
		switch {
		case ch >= 0x2460 && ch <= 0x2473:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2460 + 1)))
			b.WriteByte(')')
		case ch >= 0x2474 && ch <= 0x2487:
			b.WriteByte('(')
			b.WriteString(strconv.Itoa(int(ch - 0x2474 + 1)))
			b.WriteByte(')')
		case ch >= 0x2488 && ch <= 0x249b:
			b.WriteByte('.')
			b.WriteString(strconv.Itoa(int(ch - 0x2488 + 1)))
		default:
			b.WriteRune(ch)
		}
	}
	s := norm.NFKC.String(b.String())
	s = strings.NewReplacer("（", "(", "）", ")", "．", ".", "、", "").Replace(s)
	s = reNormNoTrim.ReplaceAllString(s, "")
	s = strings.TrimRight(s, ".．、")
	return strings.TrimSpace(s)
}

// FormatPartNo formats a sub-question number consistently as "(1)" or preserves circled numerals.
func FormatPartNo(partNo string) string {
	t := strings.TrimSpace(partNo)
	if t == "" {
		return "(1)"
	}
	r := []rune(t)[0]
	if r == '(' || r == '（' || (r >= 0x2460 && r <= 0x2473) {
		return t
	}
	return "(" + t + ")"
}

// FormatQuestionHeading returns "第 X 题" unless already wrapped.
func FormatQuestionHeading(no string) string {
	t := strings.TrimSpace(no)
	if t == "" {
		return "题目"
	}
	if reQuestionHeading.MatchString(t) {
		return t
	}
	return "第 " + t + " 题"
}

// FormatNumberCompact formats finite numbers without trailing ".00".
func FormatNumberCompact(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "—"
	}
	rounded := math.Round(v*100) / 100
	if rounded == math.Trunc(rounded) {
		return strconv.FormatInt(int64(rounded), 10)
	}
	return strconv.FormatFloat(rounded, 'f', -1, 64)
}

// FormatOptScore formats a nullable score pointer compactly.
func FormatOptScore(v *float64) string {
	if v == nil {
		return "待核"
	}
	return FormatNumberCompact(*v)
}

// NaturalQuestionCompare orders question numbers naturally (1 < 2 < 10 < 19(1) < 19(10)).
func NaturalQuestionCompare(a, b string) int {
	ka := questionSortKey(a)
	kb := questionSortKey(b)
	n := len(ka)
	if len(kb) > n {
		n = len(kb)
	}
	for i := 0; i < n; i++ {
		if i >= len(ka) {
			return -1
		}
		if i >= len(kb) {
			return 1
		}
		if ka[i].isNum && kb[i].isNum {
			if ka[i].num != kb[i].num {
				if ka[i].num < kb[i].num {
					return -1
				}
				return 1
			}
			continue
		}
		if ka[i].str != kb[i].str {
			if ka[i].str < kb[i].str {
				return -1
			}
			return 1
		}
	}
	return strings.Compare(a, b)
}

type sortAtom struct {
	isNum bool
	num   int
	str   string
}

func questionSortKey(raw string) []sortAtom {
	s := reNormNoTrim.ReplaceAllString(norm.NFKC.String(raw), "")
	parts := reSortToken.FindAllString(s, -1)
	if len(parts) == 0 {
		parts = []string{s}
	}
	out := make([]sortAtom, 0, len(parts))
	for _, p := range parts {
		if v, err := strconv.Atoi(p); err == nil {
			out = append(out, sortAtom{isNum: true, num: v})
			continue
		}
		if v, ok := cnNums[p]; ok {
			out = append(out, sortAtom{isNum: true, num: v})
			continue
		}
		lower := strings.ToLower(p)
		if v, ok := romanNums[lower]; ok {
			out = append(out, sortAtom{isNum: true, num: v})
			continue
		}
		out = append(out, sortAtom{str: lower})
	}
	return out
}

// OrderStructuredOptions sorts A-H single-letter options canonically while preserving custom keys.
func OrderStructuredOptions(opts []StructuredOption) []StructuredOption {
	cp := append([]StructuredOption(nil), opts...)
	if len(cp) <= 1 {
		return cp
	}
	for _, o := range cp {
		if !reSingleOptKey.MatchString(strings.TrimSpace(o.Key)) {
			return cp
		}
	}
	sort.SliceStable(cp, func(i, j int) bool {
		return strings.ToUpper(strings.TrimSpace(cp[i].Key)) < strings.ToUpper(strings.TrimSpace(cp[j].Key))
	})
	return cp
}

// IsMathVectorKind returns true for vector-first diagram kinds.
func IsMathVectorKind(kind string) bool {
	return figurepolicy.VectorOnly(kind)
}

func formatRubricSummary(rubric []RubricItem) []string {
	if len(rubric) == 0 {
		return nil
	}
	out := make([]string, 0, len(rubric))
	for _, rb := range rubric {
		rule := strings.TrimSpace(rb.Rule)
		if rule != "" {
			out = append(out, fmt.Sprintf("%s（%s 分：%s）", rb.Step, FormatNumberCompact(rb.Points), rule))
		} else {
			out = append(out, fmt.Sprintf("%s（%s 分）", rb.Step, FormatNumberCompact(rb.Points)))
		}
	}
	return out
}

// DecodeJSON unmarshals a JSONB byte slice into dst, ignoring empty/null payloads.
func DecodeJSON[T any](raw []byte) T {
	var zero T
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return zero
	}
	var dst T
	if err := json.Unmarshal(raw, &dst); err != nil {
		return zero
	}
	return dst
}

// StripControlChars removes NUL and ASCII control bytes except \n and \t.
func StripControlChars(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r == '\r' || unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}

func ptrStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
