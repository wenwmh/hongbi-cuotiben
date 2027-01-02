package grader

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

type rawAIStepScore struct {
	StepID   string  `json:"stepId"`
	Step     string  `json:"step"`
	Score    float64 `json:"score"`
	MaxScore float64 `json:"maxScore"`
	Note     string  `json:"note"`
}

type rawAIPartResult struct {
	PartID             string           `json:"partId"`
	PartIDAlt          string           `json:"part_id"`
	PartNo             string           `json:"partNo"`
	PartNoAlt          string           `json:"part_no"`
	Verdict            string           `json:"verdict"`
	Score              *float64         `json:"score"`
	MaxScore           *float64         `json:"maxScore"`
	MaxScoreAlt        *float64         `json:"max_score"`
	StudentAnswerLatex string           `json:"studentAnswerLatex"`
	StudentAnswerAlt   string           `json:"student_answer_latex"`
	StudentSteps       []string         `json:"studentSteps"`
	StudentStepsAlt    []string         `json:"student_steps"`
	StepScores         []rawAIStepScore `json:"stepScores"`
	StepScoresAlt      []rawAIStepScore `json:"step_scores"`
	ErrorTag           *string          `json:"errorTag"`
	ErrorTagAlt        *string          `json:"error_tag"`
	Comment            string           `json:"comment"`
}

type rawGradeRow struct {
	CamelParts         []rawAIPartResult `json:"partResults,omitempty"`
	SlotID             string            `json:"slot_id,omitempty"`
	SlotIDAlt          string            `json:"slotId,omitempty"`
	QuestionNo         string            `json:"question_no"`
	Page               *int              `json:"page"`
	Pages              []int             `json:"pages"`
	AnchorY            *float64          `json:"anchor_y"`
	AnswerRegions      []any             `json:"answer_regions"`
	SelectedOption     *string           `json:"selected_option"`
	PartResults        []rawAIPartResult `json:"part_results"`
	Verdict            string            `json:"verdict"`
	Score              *float64          `json:"score"`
	MaxScore           float64           `json:"max_score"`
	NeedsReview        bool              `json:"needs_review"`
	StudentAnswerLatex string            `json:"student_answer_latex"`
	StudentSteps       []string          `json:"student_steps"`
	StepScores         []rawAIStepScore  `json:"step_scores"`
	ErrorTag           *string           `json:"error_tag"`
	Comment            string            `json:"comment"`
	WrongExcerptLatex  *string           `json:"wrong_excerpt_latex"`
	FigureBBox         any               `json:"figure_bbox"`
	FigurePage         *int              `json:"figure_page"`
	QuestionToTeacher  string            `json:"question_to_teacher"`
	Alternatives       []ReadingOption   `json:"alternatives"`
}

type rawGradesPayload struct {
	Results                 []rawGradeRow `json:"results"`
	AnswerSheetWithoutStems bool          `json:"answer_sheet_without_stems"`
	AnswerSheetNotice       string        `json:"answer_sheet_notice"`
	DetectedStudentName     string        `json:"detected_student_name"`
}

var gradesOutputJSONSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"results": map[string]any{
			"type": "array",
			"items": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"slot_id":              map[string]any{"type": "string"},
					"question_no":          map[string]any{"type": "string"},
					"page":                 map[string]any{"type": "integer"},
					"pages":                map[string]any{"type": "array", "items": map[string]any{"type": "integer"}},
					"anchor_y":             map[string]any{"type": []string{"number", "null"}},
					"answer_regions":       map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
					"selected_option":      map[string]any{"type": []string{"string", "null"}},
					"part_results":         map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
					"verdict":              map[string]any{"type": "string", "enum": []string{"correct", "partial", "wrong", "blank", "review"}},
					"score":                map[string]any{"type": []string{"number", "null"}},
					"max_score":            map[string]any{"type": "number"},
					"needs_review":         map[string]any{"type": "boolean"},
					"student_answer_latex": map[string]any{"type": "string"},
					"student_steps":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"step_scores":          map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
					"error_tag":            map[string]any{"type": []string{"string", "null"}},
					"comment":              map[string]any{"type": "string"},
					"wrong_excerpt_latex":  map[string]any{"type": []string{"string", "null"}},
					"figure_bbox":          map[string]any{"type": []string{"array", "null"}},
					"figure_page":          map[string]any{"type": []string{"integer", "null"}},
					"question_to_teacher":  map[string]any{"type": "string"},
					"alternatives":         map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				},
				"required": []string{"question_no", "verdict", "score", "max_score"},
			},
		},
		"answer_sheet_without_stems": map[string]any{"type": "boolean"},
		"answer_sheet_notice":        map[string]any{"type": "string"},
	},
	"required": []string{"results"},
}

func validateGradesPayload(raw any, minResults int, standards []StandardItem, witnesses ...*agent.MathWitnessSession) (*rawGradesPayload, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var payload rawGradesPayload
	if err := json.Unmarshal(b, &payload); err != nil {
		return nil, fmt.Errorf("批改结果 JSON 结构不合法: %w", err)
	}
	if len(payload.Results) < minResults || len(payload.Results) > 500 {
		return nil, fmt.Errorf("results 数量(%d)不在允许范围 [%d, 500] 内", len(payload.Results), minResults)
	}
	rawNos := make([]string, len(payload.Results))
	for i := range payload.Results {
		rawNos[i] = payload.Results[i].QuestionNo
	}
	baseCount, knownMods := analyzeWindowQuestionNos(rawNos)
	seenNo := make(map[string]int, len(payload.Results))
	for i := range payload.Results {
		cleanNo := strings.TrimSpace(StripNul(payload.Results[i].QuestionNo))
		nk := NormalizeQuestionNo(cleanNo)
		seenNo[nk]++
		isSingleBase := baseCount[baseQuestionNorm(cleanNo)] == 1
		if err := validateGradeRowWithContext(&payload.Results[i], i, seenNo[nk], isSingleBase, knownMods, standards, witnesses...); err != nil {
			return nil, err
		}
	}
	return &payload, nil
}

func validateGradeRow(r *rawGradeRow, idx int, standards []StandardItem, witnesses ...*agent.MathWitnessSession) error {
	return validateGradeRowWithOccurrence(r, idx, 1, standards, witnesses...)
}

func validateGradeRowWithOccurrence(r *rawGradeRow, idx, occurrence int, standards []StandardItem, witnesses ...*agent.MathWitnessSession) error {
	return validateGradeRowWithContext(r, idx, occurrence, occurrence == 1, nil, standards, witnesses...)
}

func validateGradeRowWithContext(
	r *rawGradeRow,
	idx, occurrence int,
	isSingleBaseInWin bool,
	knownModNums []int,
	standards []StandardItem,
	witnesses ...*agent.MathWitnessSession,
) error {
	var witness *agent.MathWitnessSession
	if len(witnesses) > 0 {
		witness = witnesses[0]
	}
	if len(r.AnswerRegions) > assets.MaxAnswerRegions {
		return fmt.Errorf("第 %d 题超过 %d 个作答区域，请人工核对", idx+1, assets.MaxAnswerRegions)
	}
	rawSlot := strings.TrimSpace(StripNul(r.SlotID))
	altSlot := strings.TrimSpace(StripNul(r.SlotIDAlt))
	if rawSlot != "" && altSlot != "" && rawSlot != altSlot {
		return fmt.Errorf("第 %d 条结果 slot_id 与 slotId 冲突", idx+1)
	}
	r.SlotID = firstNonEmpty(rawSlot, altSlot)
	if len([]rune(r.SlotID)) > 128 {
		return fmt.Errorf("第 %d 条结果 slot_id 超过 128 字上限", idx+1)
	}
	r.QuestionNo = strings.TrimSpace(StripNul(r.QuestionNo))
	if r.QuestionNo == "" || len([]rune(r.QuestionNo)) > 64 {
		return fmt.Errorf("第 %d 条结果缺少有效 question_no", idx+1)
	}
	if !reValidVerdict[r.Verdict] {
		return fmt.Errorf("第 %s 题 verdict(%q) 不合法", r.QuestionNo, r.Verdict)
	}
	if math.IsNaN(r.MaxScore) || math.IsInf(r.MaxScore, 0) {
		return fmt.Errorf("第 %s 题 max_score 非法", r.QuestionNo)
	}
	if r.Score != nil && (math.IsNaN(*r.Score) || math.IsInf(*r.Score, 0)) {
		return fmt.Errorf("第 %s 题 score 非法", r.QuestionNo)
	}
	totalStepChars := 0
	for si, rawSt := range r.StudentSteps {
		clean := strings.TrimSpace(StripNul(rawSt))
		if len([]rune(clean)) > StudentStepMaxChars {
			return fmt.Errorf("第 %s 题第 %d 条学生步骤超过 %d 字上限", r.QuestionNo, si+1, StudentStepMaxChars)
		}
		totalStepChars += len([]rune(clean))
	}
	if totalStepChars > StudentStepsMaxTotalChars {
		return fmt.Errorf("第 %s 题学生步骤总字数超过 %d 字上限", r.QuestionNo, StudentStepsMaxTotalChars)
	}
	seenStepIDs := make(map[string]bool)
	stepSum := 0.0
	cleanedSteps := make([]StepScoreItem, 0, len(r.StepScores))
	for si, s := range r.StepScores {
		cleanStep := strings.TrimSpace(StripNul(s.Step))
		cleanNote := strings.TrimSpace(StripNul(s.Note))
		if cleanStep == "" || len([]rune(cleanStep)) > 400 {
			return fmt.Errorf("第 %s 题第 %d 个采分点名称无效", r.QuestionNo, si+1)
		}
		if len([]rune(cleanNote)) > 1000 {
			return fmt.Errorf("第 %s 题第 %d 个采分点备注超过 1000 字上限", r.QuestionNo, si+1)
		}
		if s.MaxScore < 0 || s.MaxScore > MaxScoreLimit || s.Score < 0 || s.Score > s.MaxScore || s.Score > MaxScoreLimit {
			return fmt.Errorf("第 %s 题采分点「%s」得分(%g)不在 [0, %g] 内", r.QuestionNo, cleanStep, s.Score, s.MaxScore)
		}
		if s.StepID != "" {
			if seenStepIDs[s.StepID] {
				return fmt.Errorf("第 %s 题采分点 stepId「%s」重复", r.QuestionNo, s.StepID)
			}
			seenStepIDs[s.StepID] = true
		}
		stepSum += s.Score
		cleanedSteps = append(cleanedSteps, StepScoreItem{StepID: s.StepID, Step: cleanStep, Score: s.Score, MaxScore: s.MaxScore, Note: cleanNote})
	}
	if len(r.StepScores) > 0 && r.Score != nil && math.Abs(stepSum-*r.Score) > 0.01 {
		return fmt.Errorf("第 %s 题过程分合计(%g)与总分(%g)不一致", r.QuestionNo, RoundScore2(stepSum), *r.Score)
	}
	std, witnessNo, stdCands, slotBound := matchWindowRowStandardWithSlot(r.SlotID, r.QuestionNo, occurrence, standards)
	if len(r.CamelParts) > 0 {
		if len(r.PartResults) > 0 {
			return errors.New("小问明细重复")
		}
		r.PartResults = r.CamelParts
		r.CamelParts = nil
	}
	matchedStd, err := validateRowAgainstStandardCandidates(r, cleanedSteps, std, stdCands)
	if err != nil {
		return err
	}
	effSlotID := ""
	if slotBound && matchedStd != nil {
		effSlotID = matchedStd.PaperItemID
		witnessNo = matchedStd.No
	} else if matchedStd != nil {
		if matchedStd.No != "" && isSingleBaseInWin {
			witnessNo = matchedStd.No
		}
		if matchedStd.PaperItemID != "" && (len(stdCands) == 1 || isSingleBaseInWin) {
			effSlotID = matchedStd.PaperItemID
		}
	} else if len(standards) == 0 && r.SlotID != "" {
		effSlotID = r.SlotID
		slotBound = true
	}
	return validateGradeRowWitnessFalsification(r, witness, effSlotID, slotBound, witnessNo, isSingleBaseInWin, knownModNums, stdCands)
}

func validateRowAgainstStandardCandidates(
	r *rawGradeRow,
	cleanedSteps []StepScoreItem,
	primary *StandardItem,
	cands []*StandardItem,
) (*StandardItem, error) {
	checkOne := func(cand *StandardItem) ([]rawAIStepScore, error) {
		if len(r.PartResults) > 0 {
			if err := validateGradePartResults(r, cand); err != nil {
				return nil, err
			}
		}
		if cand != nil && len(cand.Rubric) > 0 && !(r.Score == nil && r.Verdict == "review" && len(r.StepScores) == 0) {
			normSteps, rErrs := MatchStepScoresToRubric(r.QuestionNo, cleanedSteps, cand.Rubric)
			if len(rErrs) > 0 {
				return nil, errors.New(rErrs[0])
			}
			out := make([]rawAIStepScore, len(normSteps))
			for si, ns := range normSteps {
				out[si] = rawAIStepScore{StepID: ns.StepID, Step: ns.Step, Score: ns.Score, MaxScore: ns.MaxScore, Note: ns.Note}
			}
			return out, nil
		}
		return r.StepScores, nil
	}
	if len(cands) <= 1 {
		steps, err := checkOne(primary)
		if err != nil {
			return nil, err
		}
		r.StepScores = steps
		return primary, nil
	}
	hasExactMaxMatch := false
	for _, cand := range cands {
		if cand != nil && cand.MaxScore > 0 && SameScore(cand.MaxScore, r.MaxScore) {
			hasExactMaxMatch = true
			break
		}
	}
	type passHit struct {
		cand  *StandardItem
		steps []rawAIStepScore
	}
	var passes []passHit
	var firstErr error
	for _, cand := range cands {
		if cand != nil && len(r.StepScores) == 0 && len(r.PartResults) == 0 &&
			len(cand.Rubric) == 0 && len(cand.Parts) == 0 &&
			hasExactMaxMatch && cand.MaxScore > 0 && !SameScore(cand.MaxScore, r.MaxScore) {
			continue
		}
		if len(r.PartResults) > 0 && cand != nil && len(cand.Parts) == 0 {
			continue
		}
		steps, err := checkOne(cand)
		if err == nil {
			passes = append(passes, passHit{cand: cand, steps: steps})
		} else if firstErr == nil {
			firstErr = err
		}
	}
	if len(passes) == 0 && len(r.PartResults) > 0 {
		for _, cand := range cands {
			if cand != nil && len(cand.Parts) == 0 {
				steps, err := checkOne(cand)
				if err == nil {
					passes = append(passes, passHit{cand: cand, steps: steps})
				} else if firstErr == nil {
					firstErr = err
				}
			}
		}
	}
	if len(passes) == 0 {
		if firstErr == nil {
			_, firstErr = checkOne(primary)
		}
		return nil, firstErr
	}
	if len(passes) == 1 {
		r.StepScores = passes[0].steps
		return passes[0].cand, nil
	}
	var exactPasses []passHit
	for _, p := range passes {
		if p.cand != nil && p.cand.MaxScore > 0 && SameScore(p.cand.MaxScore, r.MaxScore) {
			exactPasses = append(exactPasses, p)
		}
	}
	if len(exactPasses) == 1 {
		r.StepScores = exactPasses[0].steps
		return exactPasses[0].cand, nil
	}
	r.StepScores = passes[0].steps
	return nil, nil
}

func validateGradePartResults(r *rawGradeRow, std *StandardItem) error {
	parts, err := validateRawParts(r.PartResults, std)
	if err != nil {
		return err
	}
	if violations := ValidateCompositePartResultsInvariant(r.Verdict, r.Score, r.MaxScore, parts); len(violations) > 0 {
		return errors.New(violations[0].Message)
	}
	return nil
}

func convertRawStepScores(in []rawAIStepScore) []StepScoreItem {
	out := make([]StepScoreItem, 0, len(in))
	for _, s := range in {
		out = append(out, StepScoreItem{
			StepID: strings.TrimSpace(StripNul(s.StepID)), Step: strings.TrimSpace(StripNul(s.Step)),
			Score: s.Score, MaxScore: s.MaxScore, Note: strings.TrimSpace(StripNul(s.Note)),
		})
	}
	return out
}

func convertRawPartResults(in []rawAIPartResult) []GradedPartResult {
	if len(in) == 0 {
		return nil
	}
	out := make([]GradedPartResult, 0, len(in))
	for _, p := range in {
		maxSc := 0.0
		if p.MaxScore != nil {
			maxSc = *p.MaxScore
		} else if p.MaxScoreAlt != nil {
			maxSc = *p.MaxScoreAlt
		}
		steps := p.StudentSteps
		if len(steps) == 0 {
			steps = p.StudentStepsAlt
		}
		ss := p.StepScores
		if len(ss) == 0 {
			ss = p.StepScoresAlt
		}
		var errTag *string
		if p.Verdict != "correct" {
			cand := p.ErrorTag
			if cand == nil {
				cand = p.ErrorTagAlt
			}
			if cand != nil && reValidErrorTag[*cand] {
				t := *cand
				errTag = &t
			}
		}
		var roundedScore *float64
		if p.Score != nil {
			v := RoundScore2(*p.Score)
			roundedScore = &v
		}
		out = append(out, GradedPartResult{
			PartID:  strings.TrimSpace(firstNonEmpty(p.PartID, p.PartIDAlt)),
			PartNo:  strings.TrimSpace(firstNonEmpty(p.PartNo, p.PartNoAlt)),
			Verdict: p.Verdict, Score: roundedScore, MaxScore: RoundScore2(maxSc),
			StudentAnswerLatex: StripNul(firstNonEmpty(p.StudentAnswerLatex, p.StudentAnswerAlt)),
			StudentSteps:       cleanStringSlice(steps), StepScores: convertRawStepScores(ss),
			ErrorTag: errTag, Comment: StripNul(p.Comment),
		})
	}
	return out
}

func cleanStringSlice(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if t := strings.TrimSpace(StripNul(s)); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
