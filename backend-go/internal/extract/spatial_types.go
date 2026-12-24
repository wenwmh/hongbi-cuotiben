package extract

import (
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"golang.org/x/text/unicode/norm"
)

const (
	extractWindowSize    = 4
	extractWindowOverlap = 1
)

var (
	reMultiSpace  = regexp.MustCompile(`\s+`)
	reDoubleParen = regexp.MustCompile(`\(\((\d+)\)\)`)
	reOptLine     = regexp.MustCompile(`^\s*(?:\(?([A-HＡ-Ｈ])\)?)\s*(?:[.．、:：)）]\s*|\s+)(.*)$`)
	reSortToken   = regexp.MustCompile(`\d+|[零〇一二三四五六七八九十百]+|[ivxIVX]+|[a-zA-Z]+`)
	reDigitsOnly  = regexp.MustCompile(`^\d+$`)
)

// ExtractedOptionFigureMeta captures spatial provenance for one option's standalone figure.
type ExtractedOptionFigureMeta struct {
	OptionKey          string
	PartID             string
	PartNo             string
	FigureBBox         *[4]float64
	FigurePage         *int
	RawReportedPage    *int
	FigureKind         string
	DiagramSpec        map[string]any
	VerificationStatus string
	VerificationNote   string
}

// ExtractedPartFigureMeta captures spatial provenance for one subquestion's standalone figure.
type ExtractedPartFigureMeta struct {
	PartID             string
	PartNo             string
	FigureBBox         *[4]float64
	FigurePage         *int
	RawReportedPage    *int
	FigureKind         string
	DiagramSpec        map[string]any
	VerificationStatus string
	VerificationNote   string
}

// ExtractedQuestionRow is the normalized question produced by multi-page extraction.
type ExtractedQuestionRow struct {
	No                       string
	Kind                     string
	MaxScore                 float64
	StemLatex                string
	OptionsJson              []string
	StructuredOptions        []figures.StructuredOption
	OptionLayout             string
	Parts                    []figures.QuestionPart
	AnswerLatex              string
	AnalysisLatex            string
	AnswerSource             string
	AnswerEvidencePages      []int
	AnswerConflict           bool
	AnswerConflictNote       string
	FigureKind               string
	DiagramSpec              map[string]any
	FigureSvg                *string
	FigureTikz               *string
	FigureCaption            *string
	FigureMode               string
	KnowledgePoints          []string
	Rubric                   []map[string]any
	NormalizedText           string
	StemPage                 *int
	FigureBBox               *[4]float64
	FigurePage               *int
	RawReportedFigurePage    *int
	FigureVerificationStatus string
	FigureVerificationNote   string
	OptionFigures            []ExtractedOptionFigureMeta
	PartFigures              []ExtractedPartFigureMeta
}

// NormalizeQuestionNo normalizes circled/fullwidth question numbers for deduplication and matching.
func NormalizeQuestionNo(no string) string {
	var b strings.Builder
	for _, ch := range no {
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
	s = reMultiSpace.ReplaceAllString(s, "")
	return reDoubleParen.ReplaceAllString(s, "($1)")
}

// ParseStructuredOptionsFromLines builds StructuredOption slices from plain option lines.
func ParseStructuredOptionsFromLines(lines []string) []figures.StructuredOption {
	if len(lines) == 0 {
		return []figures.StructuredOption{}
	}
	out := make([]figures.StructuredOption, 0, len(lines))
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if m := reOptLine.FindStringSubmatch(trimmed); len(m) >= 3 {
			out = append(out, figures.StructuredOption{
				Key:          figures.NormalizeOptionKey(m[1]),
				ContentLatex: strings.TrimSpace(m[2]),
			})
		} else {
			key := string(rune('A' + i%26))
			out = append(out, figures.StructuredOption{
				Key:          key,
				ContentLatex: trimmed,
			})
		}
	}
	return out
}

func normalizeQuestionKind(kind string, optCount int) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "choice", "boolean", "fill", "written":
		return strings.ToLower(strings.TrimSpace(kind))
	default:
		if optCount >= 2 {
			return "choice"
		}
		return "written"
	}
}

// BuildExtractionWindows slices pages into 4-page interleaved windows with 1-page overlap.
func BuildExtractionWindows(pages []agent.PageImage) [][]agent.PageImage {
	n := len(pages)
	if n == 0 {
		return nil
	}
	if n <= extractWindowSize {
		cp := make([]agent.PageImage, n)
		copy(cp, pages)
		return [][]agent.PageImage{cp}
	}
	step := max(1, extractWindowSize-extractWindowOverlap)
	var out [][]agent.PageImage
	for start := 0; start < n; start += step {
		end := min(n, start+extractWindowSize)
		win := make([]agent.PageImage, end-start)
		copy(win, pages[start:end])
		out = append(out, win)
		if end == n {
			break
		}
	}
	return out
}

// SortExtractedQuestionsNaturally orders questions by natural numeric/subquestion order.
func SortExtractedQuestionsNaturally(items []ExtractedQuestionRow) []ExtractedQuestionRow {
	out := append([]ExtractedQuestionRow(nil), items...)
	sort.SliceStable(out, func(i, j int) bool {
		return compareNaturalQuestionNo(out[i].No, out[j].No) < 0
	})
	return out
}

func compareNaturalQuestionNo(a, b string) int {
	ka := questionSortTokens(a)
	kb := questionSortTokens(b)
	n := max(len(ka), len(kb))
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
		} else if ka[i].str != kb[i].str {
			if ka[i].str < kb[i].str {
				return -1
			}
			return 1
		}
	}
	return strings.Compare(a, b)
}

type sortTok struct {
	isNum bool
	num   int
	str   string
}

func questionSortTokens(raw string) []sortTok {
	s := strings.Trim(NormalizeQuestionNo(raw), "第题 ")
	parts := reSortToken.FindAllString(s, -1)
	if len(parts) == 0 {
		return []sortTok{{str: s}}
	}
	out := make([]sortTok, 0, len(parts))
	for _, p := range parts {
		if reDigitsOnly.MatchString(p) {
			v, _ := strconv.Atoi(p)
			out = append(out, sortTok{isNum: true, num: v, str: p})
		} else {
			out = append(out, sortTok{str: strings.ToLower(p)})
		}
	}
	return out
}
