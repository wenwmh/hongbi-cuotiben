package history

import (
	"encoding/json"
	"slices"
)

// RubricItem mirrors packages/schema RubricItem JSONB items.
type RubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

// Only these feedback fields can accompany the frozen question. Never decode
// solutions from assignment JSON, even if a legacy snapshot contains them.
type Feedback struct {
	AnswerLatex   string       `json:"answerLatex"`
	AnalysisLatex string       `json:"analysisLatex"`
	Rubric        []RubricItem `json:"rubric"`
	MaxScore      float64      `json:"maxScore"`
}

type Solution struct {
	Feedback
	PoolStatus   string
	AnswerSource string
	Parts        map[string]Feedback
}

// A teacher can edit a question between assigning and grading it. In that
// case the assessed revision alone cannot vouch for the frozen choices.
type gradedBody struct {
	Feedback
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions []struct {
		Key, Text, ContentLatex string
	}
}

func (b gradedBody) matches(stored StoredBody) bool {
	if b.StemLatex != stored.StemLatex || !slices.Equal(b.OptionsJSON, stored.OptionsJSON) ||
		len(b.StructuredOptions) != len(stored.StructuredOptions) {
		return false
	}
	for i, option := range b.StructuredOptions {
		text := option.Text
		if text == "" {
			text = option.ContentLatex
		}
		if option.Key != stored.StructuredOptions[i].Key || text != stored.StructuredOptions[i].Text {
			return false
		}
	}
	return true
}

func (q *StoredQuestion) matchSolution(raw json.RawMessage) *Solution {
	var live struct {
		gradedBody
		PoolStatus   string
		AnswerSource string
		Parts        []struct {
			gradedBody
			ID string
		}
	}
	if json.Unmarshal(raw, &live) != nil || !live.matches(q.StoredBody) || len(live.Parts) != len(q.Parts) {
		return nil
	}
	s := &Solution{
		Feedback:     live.Feedback,
		PoolStatus:   live.PoolStatus,
		AnswerSource: live.AnswerSource,
		Parts:        make(map[string]Feedback, len(live.Parts)),
	}
	for i, part := range live.Parts {
		if part.ID != q.Parts[i].ID || !part.matches(q.Parts[i].StoredBody) {
			return nil
		}
		s.Parts[part.ID] = part.Feedback
	}
	return s
}
