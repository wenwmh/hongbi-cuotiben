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
	Engine         *agent.ReActEngine
	Ask            AskFunc
	Config         agent.ModelConfig
	PromptCacheKey string
	Pages          []agent.PageImage
	PromptBody     string
	Instructions   string
	HighRes        bool
	Tools          []agent.ToolDef
	ExecuteTool    agent.ToolExecutor
	OnProgress     func(text string)
	OnMeta         func(meta *AIMeta)
}

type solvedCandidate struct {
	No              string
	Kind            string
	HasExplicitKind bool
	MaxScore        *float64
	StemLatex       string
	AnswerLatex     string
	AnalysisLatex   string
	AnswerSource    string
	EvidencePages   []int
	AnswerConflict  bool
	ConflictNote    string
	WitnessVerified bool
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
	AnswerSource  string                `json:"answerSource"`
	EvidencePages []int                 `json:"evidencePages"`
	Rubric        []rawSolvedRubricItem `json:"rubric"`
}

type rawSolvedWindow struct {
	Questions               []rawSolvedQuestion `json:"questions"`
	AnswerSheetWithoutStems bool                `json:"answerSheetWithoutStems"`
	AnswerSheetNotice       string              `json:"answerSheetNotice"`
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
					"answerSource":  map[string]any{"type": "string", "enum": []string{"official", "ai_generated", "teacher", "none"}},
					"evidencePages": map[string]any{"type": "array", "items": map[string]any{"type": "integer"}},
					"rubric":        map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				},
				"required": []string{"no", "kind"},
			},
		},
		"answerSheetWithoutStems": map[string]any{"type": "boolean"},
		"answerSheetNotice":       map[string]any{"type": "string"},
	},
	"required": []string{"questions"},
}

var validQuestionKinds = map[string]bool{"choice": true, "boolean": true, "fill": true, "written": true}

func hasGeometryWitnessTool(tools []agent.ToolDef) bool {
	for _, t := range tools {
		if t.Name == "verify_geometry_numeric" {
			return true
		}
	}
	return false
}

func validateSolvedWindow(raw any, witness *agent.MathWitnessSession) (*rawSolvedWindow, error) {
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
		if q.No == "" || len([]rune(q.No)) > 32 || IsPlaceholderQuestionNo(q.No) {
			return nil, fmt.Errorf("第 %d 题缺少有效题号(%q)", i+1, q.No)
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
		if witness != nil {
			if witness.IsQuestionPropositionFalsified(q.No) {
				return nil, fmt.Errorf("第 %s 题存在已被 verify_geometry_numeric 数值反例证伪的几何命题，请修正几何推导并经沙箱实测通过后再提交", q.No)
			}
			if strings.TrimSpace(q.AnswerLatex) != "" {
				if _, detail, hit := witness.FindFalsifiedForQuestion(q.No, q.AnswerLatex, CanonValueEqual); hit {
					return nil, fmt.Errorf("第 %s 题提交的答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），请修正几何推导并经沙箱实测通过后再提交", q.No, q.AnswerLatex, detail)
				}
				if _, detail, hit := witness.FindFalsified(q.AnswerLatex, CanonValueEqual); hit {
					return nil, fmt.Errorf("第 %s 题提交的答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），请修正几何推导并经沙箱实测通过后再提交", q.No, q.AnswerLatex, detail)
				}
			}
		}
	}
	return &out, nil
}

func normalizeSolvedCandidate(raw rawSolvedQuestion, windowPages ...int) solvedCandidate {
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
	ansLatex := strings.TrimSpace(StripNul(raw.AnswerLatex))
	anaLatex := strings.TrimSpace(StripNul(raw.AnalysisLatex))
	stemLatex := strings.TrimSpace(StripNul(raw.StemLatex))
	kind := inferSolvedQuestionKind(stemLatex, ansLatex, rubric)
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
	evPages := unionSolvedPages(raw.EvidencePages, windowPages)
	return solvedCandidate{
		No:              strings.TrimSpace(StripNul(raw.No)),
		Kind:            kind,
		HasExplicitKind: hasExplicitKind,
		MaxScore:        expMax,
		StemLatex:       stemLatex,
		AnswerLatex:     ansLatex,
		AnalysisLatex:   anaLatex,
		AnswerSource:    normalizeSolvedAnswerSource(raw.AnswerSource, ansLatex, anaLatex),
		EvidencePages:   evPages,
		Rubric:          rubric,
	}
}

func inferSolvedQuestionKind(stem, ans string, rubric []RubricItem) string {
	if len(rubric) > 0 {
		return "written"
	}
	trimmedAns := strings.TrimSpace(ans)
	if len(trimmedAns) >= 1 && len(trimmedAns) <= 4 && reOptLettersOnly.MatchString(trimmedAns) &&
		(strings.Contains(stem, "A.") || strings.Contains(stem, "A．") || strings.Contains(stem, "A、") || strings.Contains(stem, "（A）") || strings.Contains(stem, "(A)")) {
		return "choice"
	}
	switch trimmedAns {
	case "√", "×", "对", "错", "正确", "错误", "True", "False", "T", "F":
		if !strings.Contains(stem, "求证") && !strings.Contains(stem, "说明理由") {
			return "boolean"
		}
	}
	if strings.Contains(stem, "____") || strings.Contains(stem, "\\underline{\\quad") || strings.Contains(stem, "填空") {
		return "fill"
	}
	return "written"
}

// SolveBeforeGrade mirrors packages/pi-grader/src/solve.ts solveBeforeGrade.
func SolveBeforeGrade(ctx context.Context, input SolveBeforeGradeInput) ([]DraftStandardQuestion, *AIMeta, error) {
	merged := make(map[string]solvedCandidate)
	var order []string
	var metas []*AIMeta
	var answerSheetNotices []string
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
		winWitness := agent.NewMathWitnessSession()
		winCtx := agent.WithMathWitnessSession(ctx, winWitness)
		runRes, err := runAsk(winCtx, input.Ask, input.Engine, agent.RunRequest{
			Config:         input.Config,
			PromptCacheKey: input.PromptCacheKey,
			MinThinking:    "medium",
			SystemPrompt: prompt,
			Pages:        pages,
			OutputSchema: solveOutputJSONSchema,
			Tools:        input.Tools,
			ExecuteTool:  input.ExecuteTool,
			ImageDetail:  agent.ImageDetailHigh,
			MaxTurns:     min(16, max(7, len(pages)*2+5)),
			ToolBudgets: map[string]int{
				"crop_and_zoom":           4,
				"verify_geometry_numeric": 3,
				"run_python_math":         3,
				"verify_math":             4,
				"verify_step_chain":       3,
			},
			OnMeta: func(m agent.AIMeta) {
				winMeta = AIMetaFromAgent(m)
				if input.OnMeta != nil {
					input.OnMeta(winMeta)
				}
			},
			OnProgress: func(text string) {
				if input.OnProgress != nil {
					input.OnProgress("定锚 " + rangeLabel + " · " + text)
				}
			},
			Validate: func(raw any) (any, error) {
				return validateSolvedWindow(raw, winWitness)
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
			return nil, mergeMetasSlice(metas), err
		}
		if winMeta == nil && (runRes.Meta.Model != "" || runRes.Meta.InputTokens > 0 || runRes.Meta.OutputTokens > 0) {
			winMeta = AIMetaFromAgent(runRes.Meta)
			if input.OnMeta != nil {
				input.OnMeta(winMeta)
			}
		}
		if winMeta != nil {
			metas = append(metas, winMeta)
		}
		parsed, ok := runRes.Data.(*rawSolvedWindow)
		if !ok {
			parsed, err = validateSolvedWindow(runRes.Data, winWitness)
			if err != nil {
				return nil, mergeMetasSlice(metas), err
			}
		}
		winPageNums := make([]int, len(pages))
		for i, p := range pages {
			winPageNums[i] = p.Page
		}
		if parsed.AnswerSheetWithoutStems {
			if n := strings.TrimSpace(StripNul(parsed.AnswerSheetNotice)); n != "" {
				answerSheetNotices = append(answerSheetNotices, n)
			} else {
				answerSheetNotices = append(answerSheetNotices, "检测到纯答题卡或缺少原题题干，无法独立求解定锚，请关联题库试卷或提供参考答案")
			}
		}
		winWitness.SetWindowQuestionCount(len(parsed.Questions))
		for _, rq := range parsed.Questions {
			cand := normalizeSolvedCandidate(rq, winPageNums...)
			cand.WitnessVerified = winWitness.IsAnswerVerifiedForQuestion(cand.No, cand.AnswerLatex, CanonValueEqual) ||
				winWitness.IsAnswerVerified(cand.AnswerLatex, CanonValueEqual)
			k := NormalizeQuestionNo(cand.No)
			if ex, exists := merged[k]; exists {
				merged[k] = mergeSolvedQuestions(ex, cand)
			} else {
				merged[k] = cand
				order = append(order, k)
			}
		}
	}
	geomToolEnabled := hasGeometryWitnessTool(input.Tools)
	sort.Slice(order, func(i, j int) bool { return CompareQuestionNos(merged[order[i]].No, merged[order[j]].No) < 0 })
	questions := make([]DraftStandardQuestion, 0, len(order))
	for _, k := range order {
		c := merged[k]
		finalMax := 0.0
		if c.MaxScore != nil {
			finalMax = *c.MaxScore
		}
		finalRubric := []RubricItem{}
		if finalMax > 0 && len(c.Rubric) > 0 && SameScore(rubricPointsSum(c.Rubric), finalMax) {
			finalRubric = c.Rubric
		}
		analysis := c.AnalysisLatex
		if c.AnswerConflict && c.ConflictNote != "" && !strings.Contains(analysis, c.ConflictNote) {
			analysis = joinNonEmptyLines(analysis, c.ConflictNote)
		}
		if geomToolEnabled && IsPlanarGeometryStem(c.StemLatex) &&
			c.AnswerSource != "official" && c.AnswerSource != "teacher" &&
			!c.WitnessVerified && !strings.Contains(analysis, UnverifiedGeometryAnchorTag) {
			analysis = joinNonEmptyLines(analysis, UnverifiedGeometryAnchorTag)
		}
		questions = append(questions, DraftStandardQuestion{
			No: c.No, Kind: c.Kind, MaxScore: finalMax,
			StemLatex: c.StemLatex, AnswerLatex: c.AnswerLatex, AnalysisLatex: analysis,
			Rubric: finalRubric,
		})
	}
	if len(questions) == 0 {
		if len(answerSheetNotices) > 0 {
			return nil, mergeMetasSlice(metas), errors.New(answerSheetNotices[0])
		}
		return nil, mergeMetasSlice(metas), errors.New("独立定锚求解未识别到有效题目，请检查原卷清晰度或手动编辑草稿标准")
	}
	return questions, mergeMetasSlice(metas), nil
}

func mergeMetasSlice(metas []*AIMeta) *AIMeta {
	var combined *AIMeta
	for _, m := range metas {
		combined = MergeAIMetaCalls(combined, m)
	}
	return combined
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
