package grader

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
)

// ResolvePart accepts a missing ID only when the normalized number is unique.
func ResolvePart(parts []StandardPartItem, id, no string) (StandardPartItem, bool) {
	key := NormalizeQuestionNo(no)
	id = strings.TrimSpace(id)
	var found StandardPartItem
	numbers, ids := 0, 0
	for _, part := range parts {
		if part.ID == id {
			ids++
		}
		if NormalizeQuestionNo(part.PartNo) == key {
			found = part
			numbers++
		}
	}
	return found, key != "" && numbers == 1 && (id == "" || (ids == 1 && found.ID == id))
}

func validPoints(score, maximum float64) bool {
	return score >= 0 && score <= maximum && maximum <= MaxScoreLimit
}

func validateSteps(steps []StepScoreItem, score *float64) error {
	seen := map[string]bool{}
	total := 0.0
	for _, step := range steps {
		id := strings.TrimSpace(step.StepID)
		name := strings.TrimSpace(step.Step)
		if name == "" || len([]rune(name)) > 400 || len([]rune(step.Note)) > 1000 || !validPoints(step.Score, step.MaxScore) {
			return fmt.Errorf("采分点「%s」名称、备注或得分无效", name)
		}
		if id != "" && seen[id] {
			return fmt.Errorf("采分点 stepId「%s」重复", id)
		}
		seen[id] = true
		total += step.Score
	}
	if score != nil && len(steps) > 0 && math.Abs(total-*score) > 0.01 {
		return fmt.Errorf("过程分合计(%g)与得分(%g)不一致", total, *score)
	}
	return nil
}

// ValidatePartScoring also covers questions without a rubric.
func ValidatePartScoring(part GradedPartResult) error {
	if !validPoints(0, part.MaxScore) || (part.Score != nil && !validPoints(*part.Score, part.MaxScore)) {
		return fmt.Errorf("小问 %s 得分不在合法范围内", part.PartNo)
	}
	return validateSteps(part.StepScores, part.Score)
}

func decodeAliases(data []byte, dst any, aliases map[string]string) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	for alias, key := range aliases {
		if value, ok := fields[alias]; ok {
			if _, exists := fields[key]; exists {
				return fmt.Errorf("重复评分字段 %s", key)
			}
			fields[key] = value
			delete(fields, alias)
		}
	}
	normalized, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return json.Unmarshal(normalized, dst)
}

func (s *rawAIStepScore) UnmarshalJSON(data []byte) error {
	type plain rawAIStepScore
	return decodeAliases(data, (*plain)(s), map[string]string{"step_id": "stepId", "max_score": "maxScore"})
}

func (r *rawGradeRow) UnmarshalJSON(data []byte) error {
	type plain rawGradeRow
	return decodeAliases(data, (*plain)(r), map[string]string{"partResults": "part_results", "stepScores": "step_scores", "questionNo": "question_no", "maxScore": "max_score"})
}

func (r *rawRecheckOutput) UnmarshalJSON(data []byte) error {
	type plain rawRecheckOutput
	return decodeAliases(data, (*plain)(r), map[string]string{"partResults": "part_results", "stepScores": "step_scores", "maxScore": "max_score"})
}
