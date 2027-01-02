package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// ShouldAdversarialRecheck mirrors packages/pi-grader/src/recheck.ts shouldAdversarialRecheck.
func ShouldAdversarialRecheck(row GradedQuestion, std *StandardItem) bool {
	if row.Status == "needs_review" {
		return true
	}
	if row.MaxScore == 0 || row.MaxScore >= 6 {
		return true
	}
	if !standardHasReferenceTruth(std) && row.Verdict != "blank" {
		return true
	}
	if std != nil && (std.Kind == "written" || len(std.Rubric) > 0) {
		return true
	}
	return len(row.StudentSteps) > 0 || len(row.StepScores) > 0
}

type RecheckCandidate struct {
	Index int
	Row   GradedQuestion
}

// SelectRecheckCandidates selects up to maxCount high-risk questions prioritized by
// needs_review first -> maxScore descending -> original order ascending.
func SelectRecheckCandidates(rows []GradedQuestion, stdByNorm map[string]*StandardItem, maxCount int) []RecheckCandidate {
	if maxCount <= 0 {
		return nil
	}
	stdBySlot := make(map[string]*StandardItem, len(stdByNorm))
	for _, s := range stdByNorm {
		if s != nil && s.PaperItemID != "" {
			stdBySlot[s.PaperItemID] = s
		}
	}
	var cands []RecheckCandidate
	for i, row := range rows {
		var std *StandardItem
		if row.PaperItemID != "" {
			std = stdByNorm["slot:"+row.PaperItemID]
			if std == nil {
				std = stdByNorm[row.PaperItemID]
			}
			if std == nil {
				std = stdBySlot[row.PaperItemID]
			}
		}
		if std == nil {
			cand := stdByNorm[NormalizeQuestionNo(row.QuestionNo)]
			if cand != nil && (row.PaperItemID == "" || cand.PaperItemID == "" || cand.PaperItemID == row.PaperItemID) {
				std = cand
			}
		}
		if ShouldAdversarialRecheck(row, std) {
			cands = append(cands, RecheckCandidate{Index: i, Row: row})
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		aRev := 1
		if cands[i].Row.Status == "needs_review" {
			aRev = 0
		}
		bRev := 1
		if cands[j].Row.Status == "needs_review" {
			bRev = 0
		}
		if aRev != bRev {
			return aRev < bRev
		}
		if cands[i].Row.MaxScore != cands[j].Row.MaxScore {
			return cands[i].Row.MaxScore > cands[j].Row.MaxScore
		}
		return cands[i].Index < cands[j].Index
	})
	if len(cands) > maxCount {
		cands = cands[:maxCount]
	}
	return cands
}

// RecheckQuestionInput configures RecheckSingleQuestion.
type RecheckQuestionInput struct {
	Engine           *agent.ReActEngine
	Ask              AskFunc
	Config           agent.ModelConfig
	PromptCacheKey   string
	ModelName        string
	Pages            []agent.PageImage
	References       []agent.PageImage
	QuestionNo       string
	ExpectedMaxScore float64
	Standard         *StandardItem
	Primary          RecheckPrimarySummary
	TemplateBody     string
	Instructions     string
	ReferenceText    string
	Tools            []agent.ToolDef
	ExecuteTool      agent.ToolExecutor
	OnProgress       func(text string)
	OnMeta           func(meta *AIMeta)
}

type rawRecheckOutput struct {
	CamelParts        []rawAIPartResult `json:"partResults,omitempty"`
	Reading           string            `json:"reading"`
	Reason            string            `json:"review_reason_code"`
	Alternatives      []ReadingOption   `json:"alternatives"`
	QuestionToTeacher string            `json:"questionToTeacher"`
	IntentSummary     string            `json:"intentSummary"`
	Verdict           string            `json:"verdict"`
	Score             *float64          `json:"score"`
	MaxScore          float64           `json:"max_score"`
	StepScores        []rawAIStepScore  `json:"step_scores"`
	PartResults       []rawAIPartResult `json:"part_results"`
	ErrorTag          *string           `json:"error_tag"`
	Issues            []string          `json:"issues"`
	Comment           string            `json:"comment"`
}

var recheckOutputJSONSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"reading":            map[string]any{"type": "string"},
		"review_reason_code": map[string]any{"type": "string", "enum": []string{"", "reading_diff", "step_score", "composite_part", "stroke_annotation", "missing_page"}},
		"alternatives":       map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
		"questionToTeacher":  map[string]any{"type": "string"},
		"intentSummary":      map[string]any{"type": "string"},
		"verdict":            map[string]any{"type": "string", "enum": []string{"correct", "partial", "wrong", "blank", "review"}},
		"score":              map[string]any{"type": []string{"number", "null"}},
		"max_score":          map[string]any{"type": "number"},
		"step_scores": map[string]any{
			"type":  "array",
			"items": map[string]any{"type": "object"},
		},
		"part_results": map[string]any{
			"type":  "array",
			"items": map[string]any{"type": "object"},
		},
		"error_tag": map[string]any{"type": []string{"string", "null"}},
		"issues":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		"comment":   map[string]any{"type": "string"},
	},
	"required": []string{"reading", "verdict", "score", "max_score", "issues", "comment", "step_scores", "part_results", "intentSummary", "questionToTeacher"},
}

func validateRecheckOutput(raw any, questionNo string, expectedMax float64, rubric []RubricItem, std *StandardItem, witnesses ...*agent.MathWitnessSession) (*rawRecheckOutput, error) {
	var witness *agent.MathWitnessSession
	if len(witnesses) > 0 {
		witness = witnesses[0]
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var out rawRecheckOutput
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, wrapRecheckValidationErr("复核结果 JSON 结构不合法: %v", err)
	}
	if len(out.CamelParts) > 0 {
		if len(out.PartResults) > 0 {
			return nil, wrapRecheckValidationErr("小问明细重复")
		}
		out.PartResults = out.CamelParts
	}
	if !SameScore(out.MaxScore, expectedMax) {
		return nil, wrapRecheckValidationErr("复核满分(%g)必须严格等于本题满分(%g)", out.MaxScore, expectedMax)
	}
	if v := ValidateScoreVerdictInvariant(out.Verdict, out.Score, expectedMax); v != nil {
		return nil, wrapRecheckValidationErr("复核结果违反计分不变量：%s", v.Message)
	}
	if out.Score == nil && len(out.StepScores) > 0 {
		return nil, wrapRecheckValidationErr("复核总分为 null（待人工判分）时 step_scores 必须留空数组 []")
	}
	if std != nil && len(std.Parts) == 0 {
		out.PartResults = nil
		for i := range out.Alternatives {
			out.Alternatives[i].PartScores = nil
		}
	}
	if err := out.validateReadings(expectedMax, std); err != nil {
		return nil, wrapRecheckValidationErr("%v", err)
	}
	if std != nil && len(std.Parts) > 0 && out.Score != nil && len(out.PartResults) == 0 {
		return nil, wrapRecheckValidationErr("本题为复合大题（共 %d 个标准小问），复核给出明确总分时必须在 part_results 中提供完整且守恒的小问明细", len(std.Parts))
	}
	if len(out.PartResults) > 0 {
		if _, err := validateRecheckPartResults(out.PartResults, out.Verdict, out.Score, expectedMax, std); err != nil {
			return nil, wrapRecheckValidationErr("%v", err)
		}
	}

	var rubricByID map[string]RubricItem
	if len(rubric) > 0 {
		rubricByID = make(map[string]RubricItem, len(rubric))
		for _, r := range rubric {
			rubricByID[r.ID] = r
		}
	}
	seenIDs := make(map[string]bool)
	var sumCents int64
	for _, st := range out.StepScores {
		if strings.TrimSpace(StripNul(st.Step)) == "" {
			return nil, wrapRecheckValidationErr("步骤描述不能为空或仅包含非法控制字符")
		}
		if st.Score < 0 || st.MaxScore < 0 || ToScoreCents(st.Score) > ToScoreCents(st.MaxScore) {
			return nil, wrapRecheckValidationErr("步骤「%s」得分(%g)不得超过该步满分(%g)", st.Step, st.Score, st.MaxScore)
		}
		if st.StepID != "" {
			if seenIDs[st.StepID] {
				return nil, wrapRecheckValidationErr("步骤分 stepId(%s) 不可重复", st.StepID)
			}
			seenIDs[st.StepID] = true
		}
		if rubricByID != nil {
			target, ok := rubricByID[st.StepID]
			if !ok {
				return nil, wrapRecheckValidationErr("本题提供标准采分点，步骤「%s」的 stepId 必须匹配标准 rubric.id", st.Step)
			}
			if !SameScore(st.MaxScore, target.Points) {
				return nil, wrapRecheckValidationErr("采分点 %s 的 maxScore(%g) 必须等于标准分值(%g)", st.StepID, st.MaxScore, target.Points)
			}
		}
		sumCents += ToScoreCents(st.Score)
	}
	if rubricByID != nil && len(out.StepScores) > 0 && len(seenIDs) != len(rubricByID) {
		return nil, wrapRecheckValidationErr("本题有 %d 个标准采分点，step_scores 须完整覆盖全部采分点", len(rubricByID))
	}
	if len(out.StepScores) > 0 && out.Score != nil && sumCents != ToScoreCents(*out.Score) {
		return nil, wrapRecheckValidationErr("复核步骤分合计(%g)与复核总分(%g)不一致", float64(sumCents)/100.0, *out.Score)
	}
	if witness != nil {
		if out.Verdict == "correct" {
			if witness.IsQuestionPropositionFalsified(questionNo) {
				return nil, wrapRecheckValidationErr("第 %s 题存在已被 verify_geometry_numeric 数值反例证伪的几何命题，请重新核实或改判", questionNo)
			}
			if _, detail, hit := witness.FindFalsifiedForQuestion(questionNo, out.Reading, CanonValueEqual); hit {
				return nil, wrapRecheckValidationErr("复核认定的答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），请重新核实或改判", out.Reading, detail)
			}
		}
		for _, pr := range out.PartResults {
			if pr.Verdict == "correct" {
				pAns := firstNonEmpty(pr.StudentAnswerLatex, pr.StudentAnswerAlt)
				pNo := firstNonEmpty(pr.PartNo, pr.PartNoAlt)
				partWitnessNo := formatPartWitnessNo(questionNo, pNo)
				if witness.IsQuestionPropositionFalsified(questionNo) || (partWitnessNo != "" && witness.IsQuestionPropositionFalsified(partWitnessNo)) {
					return nil, wrapRecheckValidationErr("复核认定的小问 %s 存在已被 verify_geometry_numeric 数值反例证伪的几何命题，请重新核实或改判", pNo)
				}
				if _, detail, hit := witness.FindFalsifiedForQuestion(questionNo, pAns, CanonValueEqual); hit {
					return nil, wrapRecheckValidationErr("复核认定的小问 %s 答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），请重新核实或改判", pNo, pAns, detail)
				}
				if partWitnessNo != "" {
					if _, detail, hit := witness.FindFalsifiedForQuestion(partWitnessNo, pAns, CanonValueEqual); hit {
						return nil, wrapRecheckValidationErr("复核认定的小问 %s 答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），请重新核实或改判", pNo, pAns, detail)
					}
				}
			}
		}
	}
	return &out, nil
}

// RecheckSingleQuestion grades from the original images before comparing either result.
func RecheckSingleQuestion(ctx context.Context, input RecheckQuestionInput) (*QuestionRecheck, error) {
	prompt := ComposeRecheckPrompt(
		input.QuestionNo, input.ExpectedMaxScore, input.Standard,
		input.TemplateBody, input.Instructions, input.ReferenceText,
	)
	var rubric []RubricItem
	if input.Standard != nil {
		rubric = input.Standard.Rubric
	}
	effRefs := input.References
	if input.Standard != nil && strings.TrimSpace(input.Standard.AnswerLatex) != "" {
		effRefs = nil
	}
	var capturedMeta *AIMeta
	rcWitness := agent.NewMathWitnessSession()
	rcWitness.SetWindowQuestionCount(1)
	rcCtx := agent.WithMathWitnessSession(ctx, rcWitness)
	runRes, err := runAsk(rcCtx, input.Ask, input.Engine, agent.RunRequest{
		Config:         input.Config,
		PromptCacheKey: input.PromptCacheKey,
		SystemPrompt:   prompt,
		Pages:          input.Pages,
		References:     effRefs,
		OutputSchema:   recheckOutputJSONSchema,
		Tools:          input.Tools,
		ExecuteTool:    input.ExecuteTool,
		ImageDetail:    agent.ImageDetailHigh,
		MaxTurns:       7,
		ToolBudgets: map[string]int{
			"crop_and_zoom":           4,
			"verify_geometry_numeric": 2,
			"run_python_math":         2,
			"verify_math":             3,
			"verify_step_chain":       2,
		},
		OnMeta: func(m agent.AIMeta) {
			capturedMeta = SanitizeAIMeta(AIMetaFromAgent(m))
			if input.OnMeta != nil {
				input.OnMeta(capturedMeta)
			}
		},
		OnProgress: func(text string) {
			if input.OnProgress != nil {
				input.OnProgress(fmt.Sprintf("独立复核第 %s 题 · %s", input.QuestionNo, text))
			}
		},
		Validate: func(raw any) (any, error) {
			return validateRecheckOutput(raw, input.QuestionNo, input.ExpectedMaxScore, rubric, input.Standard, rcWitness)
		},
	})
	if err != nil {
		return nil, err
	}
	if capturedMeta == nil && (runRes.Meta.Model != "" || runRes.Meta.InputTokens > 0 || runRes.Meta.OutputTokens > 0) {
		capturedMeta = SanitizeAIMeta(AIMetaFromAgent(runRes.Meta))
	}
	parsed, ok := runRes.Data.(*rawRecheckOutput)
	if !ok {
		parsed, err = validateRecheckOutput(runRes.Data, input.QuestionNo, input.ExpectedMaxScore, rubric, input.Standard, rcWitness)
		if err != nil {
			return nil, err
		}
	}
	rawSteps := make([]StepScoreItem, len(parsed.StepScores))
	for i, s := range parsed.StepScores {
		rawSteps[i] = StepScoreItem{
			StepID:   s.StepID,
			Step:     TruncateRunes(strings.TrimSpace(s.Step), 400),
			Score:    RoundScore2(s.Score),
			MaxScore: RoundScore2(s.MaxScore),
			Note:     TruncateRunes(s.Note, 1000),
		}
	}
	cleanSteps := rawSteps
	if len(rubric) > 0 && len(rawSteps) > 0 {
		byID := make(map[string]StepScoreItem, len(rawSteps))
		for _, s := range rawSteps {
			if s.StepID != "" {
				byID[s.StepID] = s
			}
		}
		cleanSteps = make([]StepScoreItem, len(rubric))
		for i, r := range rubric {
			hit := byID[r.ID]
			cleanSteps[i] = StepScoreItem{
				StepID: r.ID, Step: TruncateRunes(r.Step, 400), Score: hit.Score, MaxScore: RoundScore2(r.Points), Note: hit.Note,
			}
		}
	}
	if cleanSteps == nil {
		cleanSteps = []StepScoreItem{}
	}
	cleanIssues := make([]string, 0, len(parsed.Issues))
	for _, it := range parsed.Issues {
		if t := TruncateRunes(strings.TrimSpace(it), 500); t != "" {
			cleanIssues = append(cleanIssues, t)
			if len(cleanIssues) >= 10 {
				break
			}
		}
	}
	var cleanParts []GradedPartResult
	if len(parsed.PartResults) > 0 {
		cleanParts, err = validateRecheckPartResults(parsed.PartResults, parsed.Verdict, parsed.Score, input.ExpectedMaxScore, input.Standard)
		if err != nil {
			return nil, err
		}
	}
	var finalScore *float64
	if parsed.Score != nil {
		v := RoundScore2(*parsed.Score)
		finalScore = &v
	}
	var errTag *string
	if parsed.Verdict != "correct" && parsed.ErrorTag != nil && reValidErrorTag[*parsed.ErrorTag] {
		t := *parsed.ErrorTag
		errTag = &t
	}
	modelName := input.ModelName
	if capturedMeta != nil && capturedMeta.Model != "" {
		modelName = capturedMeta.Model
	}
	if modelName == "" {
		modelName = "recheck"
	}
	rc := &QuestionRecheck{
		Evidence:    ReviewEvidence{Primary: input.Primary.StudentAnswerLatex, Reading: parsed.Reading, Reason: parsed.Reason, Alternatives: parsed.Alternatives, IntentSummary: parsed.IntentSummary, QuestionToTeacher: parsed.QuestionToTeacher},
		Model:       TruncateRunes(modelName, 200),
		Verdict:     parsed.Verdict,
		Score:       finalScore,
		MaxScore:    RoundScore2(input.ExpectedMaxScore),
		StepScores:  cleanSteps,
		PartResults: cleanParts,
		ErrorTag:    errTag,
		Issues:      cleanIssues,
		Comment:     TruncateRunes(parsed.Comment, 4000),
		AIMeta:      SanitizeAIMeta(capturedMeta),
		CheckedAt:   FormatISOTime(time.Now()),
		ResolvedAt:  nil,
	}
	ComparePrimaryAndBlindRecheck(input.Primary, rc, input.Standard)
	return rc, nil
}
