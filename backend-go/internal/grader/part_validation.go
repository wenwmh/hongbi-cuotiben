package grader

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
)

// Accept both wire conventions but never allow contradictory aliases.
func (s *rawAIStepScore) UnmarshalJSON(data []byte) error {
	type plain rawAIStepScore
	var wire struct {
		plain
		ID       string   `json:"step_id"`
		Max      *float64 `json:"max_score"`
		CamelMax *float64 `json:"maxScore"`
		Points   *float64 `json:"score"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.Points == nil || (wire.Max == nil && wire.CamelMax == nil) ||
		(wire.Max != nil && wire.CamelMax != nil && *wire.Max != *wire.CamelMax) ||
		(wire.ID != "" && wire.StepID != "" && wire.ID != wire.StepID) {
		return fmt.Errorf("采分点分数缺失或字段冲突")
	}
	*s = rawAIStepScore(wire.plain)
	s.StepID = firstNonEmpty(s.StepID, wire.ID)
	s.Score = *wire.Points
	if wire.Max != nil {
		s.MaxScore = *wire.Max
	} else {
		s.MaxScore = *wire.CamelMax
	}
	return nil
}

func validateRawParts(raw []rawAIPartResult, std *StandardItem) ([]GradedPartResult, error) {
	parts := convertRawPartResults(raw)
	for i, p := range raw {
		if (p.PartID != "" && p.PartIDAlt != "" && p.PartID != p.PartIDAlt) ||
			(p.PartNo != "" && p.PartNoAlt != "" && NormalizeQuestionNo(p.PartNo) != NormalizeQuestionNo(p.PartNoAlt)) ||
			(p.MaxScore != nil && p.MaxScoreAlt != nil && *p.MaxScore != *p.MaxScoreAlt) ||
			(len(p.StepScores) > 0 && len(p.StepScoresAlt) > 0) {
			return nil, fmt.Errorf("第 %d 个小问字段冲突", i+1)
		}
		maxScore := p.MaxScore
		if maxScore == nil {
			maxScore = p.MaxScoreAlt
		}
		if maxScore == nil || *maxScore < 0 || *maxScore > MaxScoreLimit || p.Score != nil && (*p.Score < 0 || *p.Score > *maxScore) {
			return nil, fmt.Errorf("小问得分越界")
		}
	}
	var specs []StandardPartItem
	if std != nil {
		specs = std.Parts
	}
	return NormalizeParts(parts, specs)
}

// NormalizeParts resolves by unique number. A supplied ID must identify that exact part.
func NormalizeParts(parts []GradedPartResult, specs []StandardPartItem) ([]GradedPartResult, error) {
	byNo := make(map[string]StandardPartItem)
	ids := make(map[string]bool)
	for _, sp := range specs {
		key := NormalizeQuestionNo(sp.PartNo)
		if _, dup := byNo[key]; dup || key == "" || (sp.ID != "" && ids[sp.ID]) {
			return nil, fmt.Errorf("标准小问编号或 ID 不唯一")
		}
		byNo[key] = sp
		ids[sp.ID] = true
	}
	if len(specs) > 0 && len(parts) != len(specs) {
		return nil, fmt.Errorf("必须完整覆盖全部 %d 个标准小问", len(specs))
	}
	seen := make(map[string]bool)
	seenIDs := make(map[string]bool)
	out := make([]GradedPartResult, 0, len(parts))
	for _, p := range parts {
		key := NormalizeQuestionNo(p.PartNo)
		if key == "" || seen[key] || (p.PartID != "" && seenIDs[p.PartID]) {
			return nil, fmt.Errorf("小问 %s 编号或 ID 缺失或重复", p.PartNo)
		}
		seen[key], seenIDs[p.PartID] = true, true
		sp, found := byNo[key]
		if len(specs) > 0 {
			if !found || (p.PartID != "" && p.PartID != sp.ID) {
				return nil, fmt.Errorf("小问 %s 与标准 ID 不匹配", p.PartNo)
			}
			if math.Abs(p.MaxScore-sp.MaxScore) > 1e-9 {
				return nil, fmt.Errorf("小问 %s 满分与标准不符", p.PartNo)
			}
			p.PartID, p.PartNo = sp.ID, sp.PartNo
		}
		if v := ValidateScoreVerdictInvariant(p.Verdict, p.Score, p.MaxScore); v != nil {
			return nil, fmt.Errorf("小问 %s %s", p.PartNo, v.Message)
		}
		if err := validatePartSteps(p); err != nil {
			return nil, err
		}
		if len(sp.Rubric) > 0 && (p.Score != nil || len(p.StepScores) > 0) {
			steps, errs := MatchStepScoresToRubric(p.PartNo, p.StepScores, sp.Rubric)
			if len(errs) > 0 {
				return nil, fmt.Errorf("%s", errs[0])
			}
			p.StepScores = steps
		}
		if p.StepScores == nil {
			p.StepScores = []StepScoreItem{}
		}
		if p.StudentSteps == nil {
			p.StudentSteps = []string{}
		}
		out = append(out, p)
	}
	return out, nil
}

func validatePartSteps(p GradedPartResult) error {
	if len(p.StepScores) > 30 {
		return fmt.Errorf("小问 %s 采分点过多", p.PartNo)
	}
	seen := map[string]bool{}
	var sum float64
	for _, s := range p.StepScores {
		if strings.TrimSpace(s.Step) == "" || len([]rune(s.Step)) > 400 || len([]rune(s.Note)) > 1000 ||
			(s.StepID != "" && seen[s.StepID]) || !(s.Score >= 0 && s.Score <= s.MaxScore && s.MaxScore <= MaxScoreLimit) {
			return fmt.Errorf("小问 %s 采分点 %s 重复或得分越界", p.PartNo, s.Step)
		}
		seen[s.StepID] = true
		sum += s.Score
	}
	if len(p.StepScores) > 0 && p.Score != nil && math.Abs(sum-*p.Score) > 1e-6 {
		return fmt.Errorf("小问 %s 过程分合计与得分不一致", p.PartNo)
	}
	return nil
}
