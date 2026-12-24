package grader

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

const (
	SolveDocMaxBytes       = 128_000_000
	SolveLeaseDuration     = 5 * time.Minute
	SolveWaitTimeout       = 6 * time.Minute
	SolveHeartbeatInterval = 30 * time.Second
)

// SolveBeforeGradeInput mirrors packages/pi-grader/src/solve.ts SolveBeforeGradeInput.
type SolveBeforeGradeInput struct {
	Engine       *agent.ReActEngine
	Ask          AskFunc
	Config       agent.ModelConfig
	Pages        []agent.PageImage
	PromptBody   string
	Instructions string
	HighRes      bool
	Tools        []agent.ToolDef
	ExecuteTool  agent.ToolExecutor
	OnProgress   func(text string)
}

type solvedCandidate struct {
	No              string
	Kind            string
	HasExplicitKind bool
	MaxScore        *float64
	StemLatex       string
	AnswerLatex     string
	AnalysisLatex   string
	Rubric          []RubricItem
}

type rawSolvedRubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

type rawSolvedQuestion struct {
	No            string                `json:"no"`
	Kind          *string               `json:"kind"`
	MaxScore      *float64              `json:"maxScore"`
	StemLatex     string                `json:"stemLatex"`
	AnswerLatex   string                `json:"answerLatex"`
	AnalysisLatex string                `json:"analysisLatex"`
	Rubric        []rawSolvedRubricItem `json:"rubric"`
}

type rawSolvedWindow struct {
	Questions []rawSolvedQuestion `json:"questions"`
}

var solveOutputJSONSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"questions": map[string]any{
			"type": "array",
			"items": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"no":            map[string]any{"type": "string"},
					"kind":          map[string]any{"type": "string", "enum": []string{"choice", "boolean", "fill", "written"}},
					"maxScore":      map[string]any{"type": "number"},
					"stemLatex":     map[string]any{"type": "string"},
					"answerLatex":   map[string]any{"type": "string"},
					"analysisLatex": map[string]any{"type": "string"},
					"rubric":        map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				},
				"required": []string{"no"},
			},
		},
	},
	"required": []string{"questions"},
}

var validQuestionKinds = map[string]bool{"choice": true, "boolean": true, "fill": true, "written": true}

func validateSolvedWindow(raw any) (*rawSolvedWindow, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var out rawSolvedWindow
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, fmt.Errorf("定锚求解 JSON 结构不合法: %w", err)
	}
	if len(out.Questions) > 500 {
		return nil, errors.New("定锚题目数量超过 500 上限")
	}
	for i := range out.Questions {
		q := &out.Questions[i]
		q.No = strings.TrimSpace(StripNul(q.No))
		if q.No == "" || len([]rune(q.No)) > 32 {
			return nil, fmt.Errorf("第 %d 题缺少有效题号", i+1)
		}
		if q.Kind != nil && !validQuestionKinds[*q.Kind] {
			return nil, fmt.Errorf("第 %s 题题型(%q)无效", q.No, *q.Kind)
		}
		if q.MaxScore != nil && (math.IsNaN(*q.MaxScore) || math.IsInf(*q.MaxScore, 0) || *q.MaxScore < 0 || *q.MaxScore > MaxScoreLimit) {
			return nil, fmt.Errorf("第 %s 题满分非法", q.No)
		}
		var sumCents int64
		validCount := 0
		for _, r := range q.Rubric {
			if strings.TrimSpace(StripNul(r.Step)) == "" {
				continue
			}
			if r.Points < 0 || r.Points > MaxScoreLimit {
				return nil, fmt.Errorf("第 %s 题采分点分值非法", q.No)
			}
			sumCents += ToScoreCents(r.Points)
			validCount++
		}
		if validCount > 0 && q.MaxScore != nil {
			sum := float64(sumCents) / 100.0
			mx := float64(ToScoreCents(*q.MaxScore)) / 100.0
			if !SameScore(sum, mx) {
				return nil, fmt.Errorf("第 %s 题采分点分值合计(%g)与本题满分(%g)不一致，请调整各采分点 points 使其之和严格等于 maxScore 后重新提交", q.No, sum, mx)
			}
		}
	}
	return &out, nil
}

func normalizeSolvedCandidate(raw rawSolvedQuestion) solvedCandidate {
	type cleanedR struct {
		id     string
		step   string
		points float64
		rule   string
	}
	var cleaned []cleanedR
	var rawIDs []string
	for _, r := range raw.Rubric {
		st := strings.TrimSpace(StripNul(r.Step))
		if st == "" {
			continue
		}
		cleaned = append(cleaned, cleanedR{
			id:     strings.TrimSpace(r.ID),
			step:   TruncateRunes(st, 400),
			points: RoundScore2(r.Points),
			rule:   TruncateRunes(strings.TrimSpace(StripNul(r.Rule)), 1000),
		})
		rawIDs = append(rawIDs, strings.TrimSpace(r.ID))
	}
	alloc := AllocateUniqueIDs(rawIDs)
	rubric := make([]RubricItem, len(cleaned))
	for i, c := range cleaned {
		rubric[i] = RubricItem{ID: alloc[i], Step: c.step, Points: c.points, Rule: c.rule}
	}
	kind := "written"
	hasExplicitKind := false
	if raw.Kind != nil && validQuestionKinds[*raw.Kind] {
		kind = *raw.Kind
		hasExplicitKind = true
	}
	var expMax *float64
	if raw.MaxScore != nil {
		v := RoundScore2(*raw.MaxScore)
		expMax = &v
	}
	return solvedCandidate{
		No:              strings.TrimSpace(StripNul(raw.No)),
		Kind:            kind,
		HasExplicitKind: hasExplicitKind,
		MaxScore:        expMax,
		StemLatex:       strings.TrimSpace(StripNul(raw.StemLatex)),
		AnswerLatex:     strings.TrimSpace(StripNul(raw.AnswerLatex)),
		AnalysisLatex:   strings.TrimSpace(StripNul(raw.AnalysisLatex)),
		Rubric:          rubric,
	}
}

func rubricPointsSum(rubric []RubricItem) float64 {
	var cents int64
	for _, r := range rubric {
		cents += ToScoreCents(r.Points)
	}
	return float64(cents) / 100.0
}

func hasAnchoredRubric(q solvedCandidate) bool {
	return len(q.Rubric) > 0 && q.MaxScore != nil && SameScore(rubricPointsSum(q.Rubric), *q.MaxScore)
}

func mergeSolvedQuestions(existing, incoming solvedCandidate) solvedCandidate {
	chosenMax := existing.MaxScore
	chosenRubric := existing.Rubric
	switch {
	case len(existing.Rubric) > 0 && len(incoming.Rubric) > 0:
		exA, inA := hasAnchoredRubric(existing), hasAnchoredRubric(incoming)
		if (inA && !exA) || (inA == exA && len(incoming.Rubric) > len(existing.Rubric)) {
			chosenMax = incoming.MaxScore
			chosenRubric = incoming.Rubric
		}
	case len(incoming.Rubric) > 0:
		if incoming.MaxScore != nil {
			chosenMax = incoming.MaxScore
			chosenRubric = incoming.Rubric
		} else {
			inSum := rubricPointsSum(incoming.Rubric)
			if existing.MaxScore == nil || SameScore(*existing.MaxScore, inSum) {
				chosenMax = existing.MaxScore
				chosenRubric = incoming.Rubric
			}
		}
	case len(existing.Rubric) > 0:
		if existing.MaxScore == nil && incoming.MaxScore != nil {
			if SameScore(*incoming.MaxScore, rubricPointsSum(existing.Rubric)) {
				chosenMax = incoming.MaxScore
				chosenRubric = existing.Rubric
			} else {
				chosenMax = incoming.MaxScore
				chosenRubric = []RubricItem{}
			}
		}
	default:
		if (existing.MaxScore == nil && incoming.MaxScore != nil) ||
			(existing.MaxScore != nil && *existing.MaxScore == 0 && incoming.MaxScore != nil && *incoming.MaxScore > 0) {
			chosenMax = incoming.MaxScore
		}
	}
	pickRicher := func(a, b string) string {
		if a == "" {
			return b
		}
		if b == "" {
			return a
		}
		if len(b) > len(a) {
			return b
		}
		return a
	}
	chosenKind := existing.Kind
	if (!existing.HasExplicitKind && incoming.HasExplicitKind) ||
		(existing.Kind == "written" && incoming.Kind != "written" && len(existing.Rubric) == 0) {
		chosenKind = incoming.Kind
	}
	return solvedCandidate{
		No:              existing.No,
		Kind:            chosenKind,
		HasExplicitKind: existing.HasExplicitKind || incoming.HasExplicitKind,
		MaxScore:        chosenMax,
		StemLatex:       pickRicher(existing.StemLatex, incoming.StemLatex),
		AnswerLatex:     pickRicher(existing.AnswerLatex, incoming.AnswerLatex),
		AnalysisLatex:   pickRicher(existing.AnalysisLatex, incoming.AnalysisLatex),
		Rubric:          chosenRubric,
	}
}

// SolveBeforeGrade mirrors packages/pi-grader/src/solve.ts solveBeforeGrade.
func SolveBeforeGrade(ctx context.Context, input SolveBeforeGradeInput) ([]DraftStandardQuestion, *AIMeta, error) {
	merged := make(map[string]solvedCandidate)
	var order []string
	var metas []*AIMeta
	prompt := ComposeSolveAnchorPrompt(input.PromptBody, input.Instructions)

	queue, err := Windows(input.Pages, WindowOptions{HighRes: input.HighRes})
	if err != nil {
		return nil, nil, err
	}
	for len(queue) > 0 {
		pages := queue[0]
		queue = queue[1:]
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		rangeLabel := fmt.Sprintf("第 %d–%d 页", pages[0].Page, pages[len(pages)-1].Page)
		if input.OnProgress != nil {
			input.OnProgress(fmt.Sprintf("正在独立求解定锚（%s）", rangeLabel))
		}
		var winMeta *AIMeta
		runRes, err := runAsk(ctx, input.Ask, input.Engine, agent.RunRequest{
			Config:       input.Config,
			SystemPrompt: prompt,
			Pages:        pages,
			OutputSchema: solveOutputJSONSchema,
			Tools:        input.Tools,
			ExecuteTool:  input.ExecuteTool,
			ImageDetail:  agent.ImageDetailHigh,
			MaxTurns:     min(18, max(10, len(pages)*2+6)),
			ToolBudgets:  map[string]int{"crop_and_zoom": 6},
			OnMeta: func(m agent.AIMeta) {
				winMeta = AIMetaFromAgent(m)
			},
			OnProgress: func(text string) {
				if input.OnProgress != nil {
					input.OnProgress("定锚 " + rangeLabel + " · " + text)
				}
			},
			Validate: func(raw any) (any, error) {
				return validateSolvedWindow(raw)
			},
		})
		if err != nil {
			if winMeta != nil {
				metas = append(metas, winMeta)
			}
			if len(pages) > 1 && isOutputTruncatedErr(err) {
				mid := (len(pages) + 1) / 2
				if input.OnProgress != nil {
					input.OnProgress(fmt.Sprintf("定锚 %s 输出达到长度上限，自动拆分为两段重试", rangeLabel))
				}
				queue = append([][]agent.PageImage{pages[:mid], pages[mid:]}, queue...)
				continue
			}
			return nil, nil, err
		}
		if winMeta == nil && (runRes.Meta.Model != "" || runRes.Meta.InputTokens > 0 || runRes.Meta.OutputTokens > 0) {
			winMeta = AIMetaFromAgent(runRes.Meta)
		}
		if winMeta != nil {
			metas = append(metas, winMeta)
		}
		parsed, ok := runRes.Data.(*rawSolvedWindow)
		if !ok {
			parsed, err = validateSolvedWindow(runRes.Data)
			if err != nil {
				return nil, nil, err
			}
		}
		for _, rq := range parsed.Questions {
			cand := normalizeSolvedCandidate(rq)
			k := NormalizeQuestionNo(cand.No)
			if ex, exists := merged[k]; exists {
				merged[k] = mergeSolvedQuestions(ex, cand)
			} else {
				merged[k] = cand
				order = append(order, k)
			}
		}
	}
	sort.Slice(order, func(i, j int) bool { return CompareQuestionNos(merged[order[i]].No, merged[order[j]].No) < 0 })
	questions := make([]DraftStandardQuestion, 0, len(order))
	for _, k := range order {
		c := merged[k]
		finalMax := 5.0
		if c.MaxScore != nil {
			finalMax = *c.MaxScore
		} else if len(c.Rubric) > 0 {
			finalMax = rubricPointsSum(c.Rubric)
		}
		finalRubric := []RubricItem{}
		if len(c.Rubric) > 0 && SameScore(rubricPointsSum(c.Rubric), finalMax) {
			finalRubric = c.Rubric
		}
		questions = append(questions, DraftStandardQuestion{
			No: c.No, Kind: c.Kind, MaxScore: finalMax,
			StemLatex: c.StemLatex, AnswerLatex: c.AnswerLatex, AnalysisLatex: c.AnalysisLatex,
			Rubric: finalRubric,
		})
	}
	if len(questions) == 0 {
		return nil, nil, errors.New("独立定锚求解未识别到有效题目，请检查原卷清晰度或手动编辑草稿标准")
	}
	var combined *AIMeta
	for _, m := range metas {
		combined = MergeAIMetaCalls(combined, m)
	}
	return questions, combined, nil
}

// IsSolveLeaseActive checks whether a DraftStandard solving lease is still active.
func IsSolveLeaseActive(draft *DraftStandard, now time.Time, leaseDuration time.Duration) bool {
	if draft == nil || draft.Status != "solving" || draft.SolvingStartedAt == nil {
		return false
	}
	started, err := time.Parse(time.RFC3339Nano, *draft.SolvingStartedAt)
	if err != nil {
		return false
	}
	if leaseDuration <= 0 {
		leaseDuration = SolveLeaseDuration
	}
	return now.Sub(started) < leaseDuration
}
