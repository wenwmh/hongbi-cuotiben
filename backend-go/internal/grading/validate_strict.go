package grading

import (
	"bytes"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

// strictOptionalString rejects explicit JSON null while distinguishing omitted from a string value.
type strictOptionalString struct {
	Set   bool
	Value string
}

func (o *strictOptionalString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Set = true
	o.Value = s
	return nil
}

// strictOptionalBool rejects explicit JSON null while distinguishing omitted from a boolean value.
type strictOptionalBool struct {
	Set   bool
	Value bool
}

func (o *strictOptionalBool) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err != nil {
		return err
	}
	o.Set = true
	o.Value = b
	return nil
}

// parseStrictUintIndex parses a strict ^\d+$ non-negative integer in [0, maxVal].
func parseStrictUintIndex(raw string, maxVal int) (int, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 || n > maxVal {
		return 0, false
	}
	return n, true
}

// parseOptionalNullableString distinguishes omitted, explicit null, and bounded string value.
func parseOptionalNullableString(raw json.RawMessage, minRunes, maxRunes int) (set bool, val *string, err error) {
	if len(raw) == 0 {
		return false, nil, nil
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "null" {
		return true, nil, nil
	}
	var s string
	if uErr := json.Unmarshal(raw, &s); uErr != nil {
		return false, nil, errBadRequest("数据校验失败")
	}
	rc := len([]rune(s))
	if !noNul(s) || rc < minRunes || rc > maxRunes {
		return false, nil, errBadRequest("数据校验失败")
	}
	return true, &s, nil
}

var allowedJSONUploadMimes = map[string]bool{
	"application/pdf": true,
	"image/png":       true,
	"image/jpeg":      true,
	"image/webp":      true,
	"image/heic":      true,
}

// Flattened JSON request structs (no embedded structs) so httpx.DecodeStrictJSON's
// exact top-level key checker recognizes every JSON field.
type createBatchJSONReq struct {
	assessmentMeta
	Title            string           `json:"title"`
	ClassID          *string          `json:"classId"`
	PaperID          *string          `json:"paperId"`
	ProviderID       *string          `json:"providerId"`
	ReferenceText    string           `json:"referenceText"`
	Instructions     string           `json:"instructions"`
	RequestID        *string          `json:"requestId"`
	PromptTemplateID json.RawMessage  `json:"promptTemplateId"`
	HighRes          *bool            `json:"highRes"`
	SolveBeforeGrade *bool            `json:"solveBeforeGrade"`
	RecheckMode      *string          `json:"recheckMode"`
	ReferenceFiles   []uploadFileJSON `json:"referenceFiles"`
}

func (r createBatchJSONReq) toMeta() createBatchMeta {
	return createBatchMeta{assessmentMeta: r.assessmentMeta,
		Title: r.Title, ClassID: r.ClassID, PaperID: r.PaperID, ProviderID: r.ProviderID,
		ReferenceText: r.ReferenceText, Instructions: r.Instructions, RequestID: r.RequestID,
		PromptTemplateID: r.PromptTemplateID, HighRes: r.HighRes,
		SolveBeforeGrade: r.SolveBeforeGrade, RecheckMode: r.RecheckMode,
	}
}

type createSubmissionJSONReq struct {
	Label              string           `json:"label"`
	StudentID          *string          `json:"studentId"`
	RequestID          *string          `json:"requestId"`
	PageOrderConfirmed *bool            `json:"pageOrderConfirmed"`
	Files              []uploadFileJSON `json:"files"`
}

func (r createSubmissionJSONReq) toMeta() createSubmissionMeta {
	return createSubmissionMeta{
		Label: r.Label, StudentID: r.StudentID, RequestID: r.RequestID,
		PageOrderConfirmed: r.PageOrderConfirmed,
	}
}

type retrySubmissionJSONReq struct {
	Label              *string          `json:"label"`
	SourceRevision     *string          `json:"sourceRevision"`
	PageOrderConfirmed *bool            `json:"pageOrderConfirmed"`
	Files              []uploadFileJSON `json:"files"`
}

func (r retrySubmissionJSONReq) toMeta() retrySubmissionMeta {
	return retrySubmissionMeta{
		Label: r.Label, SourceRevision: r.SourceRevision,
		PageOrderConfirmed: r.PageOrderConfirmed,
	}
}
