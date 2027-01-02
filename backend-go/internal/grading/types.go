package grading

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

// Actor represents the authenticated caller passed from httpx.
type Actor struct {
	ID       string
	Username string
	Role     string
}

// Bridge decouples internal/grading from httpx internal details.
type Bridge interface {
	Authenticate(r *http.Request) (Actor, error)
	RequireTeacher(r *http.Request) (Actor, error)
	CheckAILimit(userID string) error
	TakeAILimit(userID string) error
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

// StatusError carries an HTTP status code, Chinese user message, and optional Retry-After.
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError unwraps StatusError for httpx bridge error translation.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func errBadRequest(msg string) error {
	return &StatusError{Status: http.StatusBadRequest, Message: msg}
}
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }
func errConflict(msg string) error  { return &StatusError{Status: http.StatusConflict, Message: msg} }
func errTooManyRequests(msg string, retryAfter int) error {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg, RetryAfterSec: retryAfter}
}
func errPayloadTooLarge(msg string) error {
	return &StatusError{Status: http.StatusRequestEntityTooLarge, Message: msg}
}
func errUnsupportedMediaType(msg string) error {
	return &StatusError{Status: http.StatusUnsupportedMediaType, Message: msg}
}
func errRequestTimeout(msg string) error {
	return &StatusError{Status: http.StatusRequestTimeout, Message: msg}
}

// SourceAsset mirrors @hongbi/schema sourceAsset.
type SourceAsset struct {
	Key            string `json:"key"`
	Mime           string `json:"mime"`
	Name           string `json:"name"`
	Bytes          int64  `json:"bytes"`
	OrderConfirmed bool   `json:"orderConfirmed,omitempty"`
}

// RubricItem mirrors @hongbi/schema rubricItem.
type RubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

// StepScoreItem mirrors @hongbi/schema stepScoreItem.
type StepScoreItem struct {
	StepID   string  `json:"stepId,omitempty"`
	Step     string  `json:"step"`
	Score    float64 `json:"score"`
	MaxScore float64 `json:"maxScore"`
	Note     string  `json:"note"`
}

// AnswerRegion mirrors @hongbi/schema answerRegion.
type AnswerRegion struct {
	Page    int        `json:"page"`
	BBox    [4]float64 `json:"bbox"`
	Kind    string     `json:"kind"`
	Source  string     `json:"source,omitempty"`
	Warning string     `json:"warning,omitempty"`
}

// DraftStandardQuestion mirrors @hongbi/schema draftStandardQuestion.
type DraftStandardQuestion struct {
	No            string       `json:"no"`
	Kind          string       `json:"kind"`
	MaxScore      float64      `json:"maxScore"`
	StemLatex     string       `json:"stemLatex"`
	AnswerLatex   string       `json:"answerLatex"`
	AnalysisLatex string       `json:"analysisLatex"`
	Rubric        []RubricItem `json:"rubric"`
}

// DraftStandard mirrors @hongbi/schema draftStandard.
type DraftStandard struct {
	Status             string                  `json:"status"`
	SourceSubmissionID *string                 `json:"sourceSubmissionId"`
	SolvingToken       *string                 `json:"solvingToken"`
	SolvingOwner       *string                 `json:"solvingOwner"`
	SolvingStartedAt   *string                 `json:"solvingStartedAt"`
	GeneratedAt        *string                 `json:"generatedAt"`
	UpdatedAt          string                  `json:"updatedAt"`
	Error              *string                 `json:"error"`
	Questions          []DraftStandardQuestion `json:"questions"`
}

// CalibrationExample mirrors @hongbi/schema calibrationExample.
type CalibrationExample struct {
	SourceResultID       string          `json:"sourceResultId"`
	StudentLabel         string          `json:"studentLabel"`
	Score                float64         `json:"score"`
	MaxScore             float64         `json:"maxScore"`
	Verdict              string          `json:"verdict"`
	StudentAnswerLatex   string          `json:"studentAnswerLatex"`
	StudentSteps         []string        `json:"studentSteps"`
	StepScores           []StepScoreItem `json:"stepScores"`
	StepScoresOverridden bool            `json:"stepScoresOverridden"`
	ErrorTag             *string         `json:"errorTag"`
	Comment              string          `json:"comment"`
}

// NullableString serializes explicit null as JSON null (when pointer is non-nil with Value==nil)
// while allowing omitempty to omit the key when the pointer itself is nil.
type NullableString struct {
	Value *string
}

func (n NullableString) MarshalJSON() ([]byte, error) {
	if n.Value == nil {
		return []byte("null"), nil
	}
	return json.Marshal(*n.Value)
}

func (n *NullableString) UnmarshalJSON(data []byte) error {
	trimmed := string(data)
	if trimmed == "null" {
		n.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	n.Value = &s
	return nil
}

// RegradeOptions mirrors @hongbi/schema regradeOptions.
type RegradeOptions struct {
	RequestID           string               `json:"requestId,omitempty"`
	Instructions        *string              `json:"instructions,omitempty"`
	PromptTemplateID    *NullableString      `json:"promptTemplateId,omitempty"`
	CalibrationExamples []CalibrationExample `json:"calibrationExamples,omitempty"`
}

// QuestionRecheck mirrors @hongbi/schema questionRecheck (z.strictObject).
// PartResults is stored in dedicated 0018 column question_results.recheck_part_results so JSONB never emits unknown keys (#102 P0-4).
type QuestionRecheck struct {
	Status      string                    `json:"status"`
	Model       string                    `json:"model"`
	Agreed      bool                      `json:"agreed"`
	Verdict     string                    `json:"verdict"`
	Score       *float64                  `json:"score"`
	MaxScore    float64                   `json:"maxScore"`
	StepScores  []StepScoreItem           `json:"stepScores"`
	ErrorTag    *string                   `json:"errorTag"`
	Issues      []string                  `json:"issues"`
	Comment     string                    `json:"comment"`
	AIMeta      json.RawMessage           `json:"aiMeta"`
	CheckedAt   string                    `json:"checkedAt"`
	ResolvedAt  *string                   `json:"resolvedAt"`
	PartResults []grader.GradedPartResult `json:"-"`
}

// BatchCounts mirrors @hongbi/schema batchCounts.
type BatchCounts struct {
	Total       int `json:"total"`
	Running     int `json:"running"`
	Done        int `json:"done"`
	Failed      int `json:"failed"`
	NeedsReview int `json:"needsReview"`
}

// BatchFeedSummaryView mirrors @hongbi/schema batchFeedSummary.
type BatchFeedSummaryView struct {
	assessmentMeta
	ID         string      `json:"id"`
	OwnerID    string      `json:"ownerId"`
	Title      string      `json:"title"`
	ClassID    *string     `json:"classId"`
	PaperID    *string     `json:"paperId"`
	PaperTitle *string     `json:"paperTitle"`
	Status     string      `json:"status"`
	Published  bool        `json:"published"`
	CreatedAt  string      `json:"createdAt"`
	Counts     BatchCounts `json:"counts"`
}

// BatchView mirrors @hongbi/schema batch.
type BatchView struct {
	assessmentMeta
	ID                 string          `json:"id"`
	OwnerID            string          `json:"ownerId"`
	RequestID          *string         `json:"requestId,omitempty"`
	RequestFingerprint *string         `json:"requestFingerprint,omitempty"`
	Title              string          `json:"title"`
	ClassID            *string         `json:"classId"`
	PaperID            *string         `json:"paperId"`
	ProviderID         *string         `json:"providerId"`
	PromptTemplateID   *string         `json:"promptTemplateId"`
	HighRes            bool            `json:"highRes"`
	SolveBeforeGrade   bool            `json:"solveBeforeGrade"`
	RecheckMode        string          `json:"recheckMode"`
	DraftStandard      json.RawMessage `json:"draftStandard"`
	ReferenceText      string          `json:"referenceText"`
	ReferenceFiles     []SourceAsset   `json:"referenceFiles"`
	Instructions       string          `json:"instructions"`
	Published          bool            `json:"published"`
	ShowAnswers        bool            `json:"showAnswers"`
	AISummary          json.RawMessage `json:"aiSummary"`
	CreatedAt          string          `json:"createdAt"`
}

// BatchSummaryView mirrors @hongbi/schema batchSummary.
type BatchSummaryView struct {
	BatchView
	Counts BatchCounts `json:"counts"`
}

// BatchPaperSummary is the nested paper object returned by GET /api/batches/:id.
type BatchPaperSummary struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Subject    string `json:"subject"`
	Status     string `json:"status"`
	SourceKind string `json:"sourceKind"`
}

// BatchDetailView is returned by GET /api/batches/:id.
type BatchDetailView struct {
	ReportGate reportGate `json:"reportGate"`
	BatchView
	Paper          *BatchPaperSummary      `json:"paper"`
	Submissions    []SubmissionView        `json:"submissions"`
	DuplicatePages BatchDuplicatePagesView `json:"duplicatePages"`
}

type DuplicatePageEntryView struct {
	SubmissionID string `json:"submissionId"`
	StudentID    string `json:"studentId"`
	StudentName  string `json:"studentName"`
	Label        string `json:"label"`
	PageIndex    int    `json:"pageIndex"`
	SHA256Prefix string `json:"sha256Prefix"`
}

type DuplicatePageGroupView struct {
	ID      string                   `json:"id"`
	Kind    string                   `json:"kind"`
	Entries []DuplicatePageEntryView `json:"entries"`
}

type BatchDuplicatePagesView struct {
	Groups []DuplicatePageGroupView `json:"groups"`
}

// SubmissionView mirrors @hongbi/schema submission.
type SubmissionView struct {
	ID                      string          `json:"id"`
	ProcessingToken         *string         `json:"processingToken,omitempty"`
	GradingRunID            *string         `json:"gradingRunId,omitempty"`
	RenderedPageSetID       *string         `json:"renderedPageSetId,omitempty"`
	SourceRevision          *string         `json:"sourceRevision,omitempty"`
	RequestID               *string         `json:"requestId,omitempty"`
	RequestFingerprint      *string         `json:"requestFingerprint,omitempty"`
	BatchID                 string          `json:"batchId"`
	StudentID               *string         `json:"studentId"`
	Label                   string          `json:"label"`
	SourceFiles             []SourceAsset   `json:"sourceFiles"`
	PageCount               int             `json:"pageCount"`
	Status                  string          `json:"status"`
	ProgressText            string          `json:"progressText"`
	Error                   *string         `json:"error"`
	TotalScore              *float64        `json:"totalScore"`
	MaxScore                *float64        `json:"maxScore"`
	NeedsReviewCount        int             `json:"needsReviewCount"`
	ExportKey               *string         `json:"exportKey"`
	ExportDetailedKey       *string         `json:"exportDetailedKey"`
	AnswerSheetWarning      *string         `json:"answerSheetWarning"`
	GradingAnomalies        json.RawMessage `json:"gradingAnomalies,omitempty"`
	GradingAnomaliesVersion *string         `json:"gradingAnomaliesVersion,omitempty"`
	CreatedAt               string          `json:"createdAt"`
	UpdatedAt               string          `json:"updatedAt"`
}

// QuestionResultView mirrors @hongbi/schema questionResult.
type QuestionResultView struct {
	ReviewProjection
	ID                   string          `json:"id"`
	SubmissionID         string          `json:"submissionId"`
	PaperQuestionID      *string         `json:"paperQuestionId"`
	QuestionID           *string         `json:"questionId"`
	PaperItemID          *string         `json:"paperItemId"`
	OrderIndex           int             `json:"orderIndex"`
	QuestionNo           string          `json:"questionNo"`
	Page                 int             `json:"page"`
	Pages                []int           `json:"pages"`
	AnchorY              *float64        `json:"anchorY"`
	SelectedOption       *string         `json:"selectedOption"`
	AnswerRegions        []AnswerRegion  `json:"answerRegions"`
	AnswerSliceKey       *string         `json:"answerSliceKey"`
	PartResults          json.RawMessage `json:"partResults"`
	Verdict              string          `json:"verdict"`
	Score                *float64        `json:"score"`
	MaxScore             float64         `json:"maxScore"`
	Status               string          `json:"status"`
	StudentAnswerLatex   string          `json:"studentAnswerLatex"`
	StudentSteps         []string        `json:"studentSteps"`
	StepScores           []StepScoreItem `json:"stepScores"`
	StepScoresOverridden bool            `json:"stepScoresOverridden"`
	ErrorTag             *string         `json:"errorTag"`
	Comment              string          `json:"comment"`
	WrongExcerptLatex    *string         `json:"wrongExcerptLatex"`
	TeacherOverridden    bool            `json:"teacherOverridden"`
	AIMeta               json.RawMessage `json:"aiMeta"`
	RegradeOptions       json.RawMessage `json:"regradeOptions,omitempty"`
	Recheck              json.RawMessage `json:"recheck"`
	RecheckStatus        *string         `json:"recheckStatus,omitempty"`
	RecheckReason        *string         `json:"recheckReason,omitempty"`
	RecheckPartResults   json.RawMessage `json:"recheckPartResults,omitempty"`
	UpdatedAt            string          `json:"updatedAt"`
}

// BatchEvent mirrors the 3 JSON event payloads published on hongbi_batch_events.
type BatchEvent struct {
	Type         string  `json:"type"`
	BatchID      string  `json:"batchId"`
	SubmissionID string  `json:"submissionId,omitempty"`
	ResultID     string  `json:"resultId,omitempty"`
	Status       string  `json:"status"`
	ProgressText *string `json:"progressText,omitempty"`
	PageCount    *int    `json:"pageCount,omitempty"`
}
