package pytools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
)

// LessonReport is data only. The service owns the template and all asset paths.
type LessonReport struct {
	Brand          string   `json:"brand"`
	Batch          string   `json:"batch"`
	Student        string   `json:"student"`
	QuestionNo     string   `json:"questionNo"`
	Stem           string   `json:"stem"`
	Work           string   `json:"work"`
	Diagnosis      string   `json:"diagnosis"`
	Parts          []string `json:"parts,omitempty"`
	Steps          []string `json:"steps,omitempty"`
	Answer         string   `json:"answer"`
	Practice       string   `json:"practice"`
	PracticeAnswer string   `json:"practiceAnswer"`
	Figures        []string `json:"figures,omitempty"`
	Evidence       []byte   `json:"evidence,omitempty"`
}

func (c *Client) LessonPDF(ctx context.Context, report LessonReport) ([]byte, error) {
	data, err := json.Marshal(report)
	if err != nil {
		return nil, err
	}
	if len(data) > 16<<20 {
		return nil, &APIError{Status: 413, Detail: "讲评单素材过大"}
	}
	out, err := c.doMultipartPDF(ctx, "/v2/pdf/lesson-report", func() (string, io.Reader, error) {
		return "application/json", bytes.NewReader(data), nil
	})
	if err != nil {
		return nil, err
	}
	if !bytes.HasPrefix(out, []byte("%PDF-")) {
		return nil, errors.New("invalid lesson PDF")
	}
	return out, nil
}
