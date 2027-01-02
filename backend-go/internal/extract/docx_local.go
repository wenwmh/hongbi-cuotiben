package extract

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

const docxChunkMaxChars = 14_000

// PreparedDocxQuestion is a normalized question parsed from a Word (.docx) document.
type PreparedDocxQuestion struct {
	figureUnknown     bool
	cleanIllustration bool
	No                string                     `json:"no"`
	Kind              string                     `json:"kind"`
	MaxScore          float64                    `json:"maxScore"`
	StemLatex         string                     `json:"stemLatex"`
	OptionsJson       []string                   `json:"optionsJson"`
	StructuredOptions []figures.StructuredOption `json:"structuredOptions"`
	OptionLayout      string                     `json:"optionLayout"`
	Parts             []figures.QuestionPart     `json:"parts"`
	AnswerLatex       string                     `json:"answerLatex"`
	AnalysisLatex     string                     `json:"analysisLatex"`
	AnswerSource      string                     `json:"answerSource"`
	AnswerConflict    bool                       `json:"hasAnswerConflict,omitempty"`
	MathWitnessStatus string                     `json:"mathWitnessStatus,omitempty"`
	MergeDiagnostics  []MergeDiagnostic          `json:"mergeDiagnostics,omitempty"`
	FigureKind        string                     `json:"figureKind"`
	DiagramSpec       json.RawMessage            `json:"diagramSpec"`
	FigureSvg         *string                    `json:"figureSvg"`
	FigureTikz        *string                    `json:"figureTikz"`
	FigureCaption     *string                    `json:"figureCaption"`
	KnowledgePoints   []string                   `json:"knowledgePoints"`
	Rubric            json.RawMessage            `json:"rubric"`
	NormalizedText    string                     `json:"normalizedText"`
	FigureImageID     string                     `json:"figureImageId,omitempty"`
}

var (
	reImgTag        = regexp.MustCompile(`\[IMG:([a-zA-Z0-9_-]{1,64})\]`)
	reSectionHeader = regexp.MustCompile(`^[一二三四五六七八九十]+[、.．]\s*(.*)$`)
	reQStart        = regexp.MustCompile(`^(?:第\s*)?(\d{1,3})\s*[.．、)）]\s*(.*)$`)
	reScoreTag      = regexp.MustCompile(`[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]`)
	reInlineAns     = regexp.MustCompile(`^(.*?)(?:【(?:参考)?答案】|(?:参考)?答案\s*[:：])\s*(.*)$`)
	reInlineAna     = regexp.MustCompile(`^(.*?)(?:【(?:解析|详解|分析|答案解析)】|(?:试题解析|解析|详解)\s*[:：])\s*(.*)$`)
	reOptSplit      = regexp.MustCompile(`(?:^|\s+)([A-H])[.．、)）]\s*`)
)

func stripImgTags(s string) string {
	return strings.TrimSpace(reImgTag.ReplaceAllString(s, ""))
}

func extractFirstValidImageID(s string, allowed map[string]struct{}) string {
	for _, m := range reImgTag.FindAllStringSubmatch(s, -1) {
		if len(m) >= 2 {
			id := m[1]
			if allowed == nil {
				return id
			}
			if _, ok := allowed[id]; ok {
				return id
			}
		}
	}
	return ""
}

func parseSectionHeader(line string) (kind string, score float64, ok bool) {
	m := reSectionHeader.FindStringSubmatch(line)
	if len(m) < 2 {
		return "", 0, false
	}
	body := m[1]
	if sm := reScoreTag.FindStringSubmatch(body); len(sm) >= 2 {
		if v, err := strconv.ParseFloat(sm[1], 64); err == nil && v > 0 {
			score = v
		}
	}
	switch {
	case strings.Contains(body, "选择"):
		return "choice", score, true
	case strings.Contains(body, "判断"):
		return "boolean", score, true
	case strings.Contains(body, "填空"):
		return "fill", score, true
	case strings.Contains(body, "解答") || strings.Contains(body, "计算") || strings.Contains(body, "证明") || strings.Contains(body, "综合"):
		return "written", score, true
	default:
		return "", 0, false
	}
}

func parseQuestionStart(line string) (no string, score float64, hasScore bool, rest string, ok bool) {
	m := reQStart.FindStringSubmatch(line)
	if len(m) < 3 {
		return "", 0, false, "", false
	}
	no = m[1]
	rest = strings.TrimSpace(m[2])
	if sm := reScoreTag.FindStringSubmatch(rest); len(sm) >= 2 {
		if v, err := strconv.ParseFloat(sm[1], 64); err == nil && v > 0 {
			score = v
			hasScore = true
		}
	}
	return no, score, hasScore, rest, true
}

func splitOptionLine(line string) []string {
	locs := reOptSplit.FindAllStringSubmatchIndex(line, -1)
	if len(locs) == 0 {
		return nil
	}
	if locs[0][0] != 0 {
		return nil
	}
	out := make([]string, 0, len(locs))
	for i, loc := range locs {
		key := line[loc[2]:loc[3]]
		valStart := loc[1]
		valEnd := len(line)
		if i+1 < len(locs) {
			valEnd = locs[i+1][0]
		}
		val := strings.TrimSpace(line[valStart:valEnd])
		out = append(out, key+". "+val)
	}
	return out
}

func parseAnswerTextMap(answerText string) map[string][][2]string {
	out := make(map[string][][2]string)
	lines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(answerText, "\r\n", "\n"), "\r", "\n"), "\n")
	var curNo string
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if reSectionHeader.MatchString(line) {
			curNo = ""
			continue
		}
		if no, _, _, rest, ok := parseQuestionStart(line); ok {
			curNo = NormalizeQuestionNo(no)
			if m := reInlineAns.FindStringSubmatch(rest); len(m) >= 3 && strings.TrimSpace(m[1]) == "" {
				rest = strings.TrimSpace(m[2])
			}
			var entry [2]string
			if m := reInlineAna.FindStringSubmatch(rest); len(m) >= 3 {
				entry = [2]string{strings.TrimSpace(m[1]), strings.TrimSpace(m[2])}
			} else {
				entry = [2]string{rest, ""}
			}
			out[curNo] = append(out[curNo], entry)
			continue
		}
		if curNo != "" && len(out[curNo]) > 0 {
			last := len(out[curNo]) - 1
			prev := out[curNo][last]
			if m := reInlineAns.FindStringSubmatch(line); len(m) >= 3 && strings.TrimSpace(m[1]) == "" {
				line = strings.TrimSpace(m[2])
			}
			if m := reInlineAna.FindStringSubmatch(line); len(m) >= 3 {
				if strings.TrimSpace(m[1]) != "" {
					prev[0] = strings.TrimSpace(prev[0] + "\n" + m[1])
				}
				prev[1] = strings.TrimSpace(prev[1] + "\n" + m[2])
			} else if prev[1] != "" {
				prev[1] = strings.TrimSpace(prev[1] + "\n" + line)
			} else {
				prev[0] = strings.TrimSpace(prev[0] + "\n" + line)
			}
			out[curNo][last] = prev
		}
	}
	return out
}

// ParseDocxQuestionsLocally deterministically splits Word text into structured questions (zero tokens).
func ParseDocxQuestionsLocally(text, answerText string, availableImageIDs []string) []PreparedDocxQuestion {
	var allowed map[string]struct{}
	if availableImageIDs != nil {
		allowed = make(map[string]struct{}, len(availableImageIDs))
		for _, id := range availableImageIDs {
			allowed[id] = struct{}{}
		}
	}
	ansMap := map[string][][2]string{}
	if strings.TrimSpace(answerText) != "" {
		ansMap = parseAnswerTextMap(answerText)
	}

	rawLines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n"), "\n")
	type draftQ struct {
		no, kind      string
		maxScore      float64
		stemLines     []string
		options       []string
		answerLines   []string
		analysisLines []string
		figID         string
		imageCount    int
	}
	sectionKind := "written"
	var sectionScore float64
	var drafts []*draftQ
	var cur *draftQ
	fieldMode := "stem"

	captureImg := func(d *draftQ, line string) {
		d.imageCount += len(reImgTag.FindAllString(line, -1))
		if d.figID == "" {
			d.figID = extractFirstValidImageID(line, allowed)
		}
	}

	for _, raw := range rawLines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if sk, sc, ok := parseSectionHeader(line); ok {
			sectionKind, sectionScore = sk, sc
			continue
		}
		if no, sc, hasSc, rest, ok := parseQuestionStart(line); ok {
			score := sectionScore
			if hasSc {
				score = sc
			}
			cur = &draftQ{no: no, kind: sectionKind, maxScore: score}
			drafts = append(drafts, cur)
			fieldMode = "stem"
			if rest != "" {
				captureImg(cur, rest)
				if m := reInlineAns.FindStringSubmatch(rest); len(m) >= 3 {
					if s := strings.TrimSpace(m[1]); s != "" {
						cur.stemLines = append(cur.stemLines, s)
					}
					tail := strings.TrimSpace(m[2])
					if ma := reInlineAna.FindStringSubmatch(tail); len(ma) >= 3 {
						if s := strings.TrimSpace(ma[1]); s != "" {
							cur.answerLines = append(cur.answerLines, s)
						}
						if s := strings.TrimSpace(ma[2]); s != "" {
							cur.analysisLines = append(cur.analysisLines, s)
						}
						fieldMode = "analysis"
					} else {
						if tail != "" {
							cur.answerLines = append(cur.answerLines, tail)
						}
						fieldMode = "answer"
					}
				} else {
					cur.stemLines = append(cur.stemLines, rest)
				}
			}
			continue
		}
		if cur == nil {
			continue
		}
		captureImg(cur, line)
		if m := reInlineAns.FindStringSubmatch(line); len(m) >= 3 && strings.TrimSpace(m[1]) == "" {
			fieldMode = "answer"
			tail := strings.TrimSpace(m[2])
			if ma := reInlineAna.FindStringSubmatch(tail); len(ma) >= 3 {
				if s := strings.TrimSpace(ma[1]); s != "" {
					cur.answerLines = append(cur.answerLines, s)
				}
				if s := strings.TrimSpace(ma[2]); s != "" {
					cur.analysisLines = append(cur.analysisLines, s)
				}
				fieldMode = "analysis"
			} else if tail != "" {
				cur.answerLines = append(cur.answerLines, tail)
			}
			continue
		}
		if m := reInlineAna.FindStringSubmatch(line); len(m) >= 3 && strings.TrimSpace(m[1]) == "" {
			fieldMode = "analysis"
			if s := strings.TrimSpace(m[2]); s != "" {
				cur.analysisLines = append(cur.analysisLines, s)
			}
			continue
		}
		switch fieldMode {
		case "stem":
			if opts := splitOptionLine(line); len(opts) > 0 {
				cur.options = append(cur.options, opts...)
				if len(cur.options) >= 2 {
					cur.kind = "choice"
				}
			} else {
				cur.stemLines = append(cur.stemLines, line)
			}
		case "answer":
			cur.answerLines = append(cur.answerLines, line)
		default:
			cur.analysisLines = append(cur.analysisLines, line)
		}
	}

	if len(drafts) == 0 {
		cleaned := stripImgTags(text)
		if cleaned == "" {
			cleaned = "（Word 试卷内容）"
		}
		var ext [2]string
		if q := ansMap["1"]; len(q) > 0 {
			ext = q[0]
		}
		q := buildPreparedDocxQ("1", "written", 0, cleaned, nil, ext[0], ext[1], extractFirstValidImageID(text, allowed))
		count := len(reImgTag.FindAllString(text, -1))
		q.figureUnknown = count > 0
		return []PreparedDocxQuestion{q}
	}

	out := make([]PreparedDocxQuestion, 0, len(drafts))
	for _, d := range drafts {
		no := strings.TrimSpace(d.no)
		if no == "" {
			no = strconv.Itoa(len(out) + 1)
		}
		origNormNo := NormalizeQuestionNo(no)
		var ext [2]string
		if q := ansMap[origNormNo]; len(q) > 0 {
			ext = q[0]
			ansMap[origNormNo] = q[1:]
		}
		stem := stripImgTags(strings.Join(d.stemLines, "\n"))
		if stem == "" {
			stem = "第 " + no + " 题"
		}
		var opts []string
		for _, o := range d.options {
			if c := stripImgTags(o); c != "" {
				opts = append(opts, c)
			}
		}
		ans := stripImgTags(strings.Join(d.answerLines, "\n"))
		if ans == "" {
			ans = ext[0]
		}
		ana := stripImgTags(strings.Join(d.analysisLines, "\n"))
		if ana == "" {
			ana = ext[1]
		}
		kind := d.kind
		if len(opts) >= 2 {
			kind = "choice"
		}
		q := buildPreparedDocxQ(no, kind, d.maxScore, stem, opts, ans, ana, d.figID)
		q.figureUnknown = d.imageCount > 0
		out = append(out, q)
	}
	return out
}

func buildPreparedDocxQ(no, kind string, score float64, stem string, opts []string, ans, ana, figID string) PreparedDocxQuestion {
	if opts == nil {
		opts = []string{}
	}
	structOpts := ParseStructuredOptionsFromLines(opts)
	ansSrc := "none"
	if strings.TrimSpace(ans) != "" || strings.TrimSpace(ana) != "" {
		ansSrc = "official"
	}
	normText := agent.NormalizeLatexForSearch(stem+" "+strings.Join(opts, " "), nil)
	return PreparedDocxQuestion{
		No:                no,
		Kind:              kind,
		MaxScore:          score,
		StemLatex:         stem,
		OptionsJson:       opts,
		StructuredOptions: structOpts,
		OptionLayout:      "auto",
		Parts:             []figures.QuestionPart{},
		AnswerLatex:       ans,
		AnalysisLatex:     ana,
		AnswerSource:      ansSrc,
		FigureKind:        "none",
		KnowledgePoints:   []string{},
		Rubric:            json.RawMessage("[]"),
		NormalizedText:    normText,
		FigureImageID:     figID,
	}
}
