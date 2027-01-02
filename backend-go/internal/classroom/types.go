package classroom

import (
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

// SourceAsset matches @hongbi/schema sourceAsset (strictly {key, name, mime, bytes}).
type SourceAsset struct {
	Key    string `json:"key"`
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"-"`
}

// UserPrefs matches @hongbi/schema prefs output shape with exact defaults and omitempty optionals.
type UserPrefs struct {
	Locale                  string `json:"locale"`
	ProviderID              string `json:"providerId,omitempty"`
	PaperProviderID         string `json:"paperProviderId,omitempty"`
	HelperProviderID        string `json:"helperProviderId,omitempty"`
	RecheckProviderID       string `json:"recheckProviderId,omitempty"`
	EmbeddingMode           string `json:"embeddingMode"`
	EmbeddingProviderID     string `json:"embeddingProviderId,omitempty"`
	DefaultGradePromptID    string `json:"defaultGradePromptId,omitempty"`
	DefaultExtractPromptID  string `json:"defaultExtractPromptId,omitempty"`
	DefaultHighRes          bool   `json:"defaultHighRes"`
	DefaultSolveBeforeGrade bool   `json:"defaultSolveBeforeGrade"`
	DefaultRecheckMode      string `json:"defaultRecheckMode"`
}

func parseUserPrefs(raw []byte) UserPrefs {
	p := UserPrefs{
		Locale:                  "zh-CN",
		EmbeddingMode:           "auto",
		DefaultHighRes:          false,
		DefaultSolveBeforeGrade: false,
		DefaultRecheckMode:      "smart",
	}
	if len(raw) == 0 {
		return p
	}
	var parsed struct {
		Locale                  *string `json:"locale"`
		ProviderID              *string `json:"providerId"`
		PaperProviderID         *string `json:"paperProviderId"`
		HelperProviderID        *string `json:"helperProviderId"`
		RecheckProviderID       *string `json:"recheckProviderId"`
		EmbeddingMode           *string `json:"embeddingMode"`
		EmbeddingProviderID     *string `json:"embeddingProviderId"`
		DefaultGradePromptID    *string `json:"defaultGradePromptId"`
		DefaultExtractPromptID  *string `json:"defaultExtractPromptId"`
		DefaultHighRes          *bool   `json:"defaultHighRes"`
		DefaultSolveBeforeGrade *bool   `json:"defaultSolveBeforeGrade"`
		DefaultRecheckMode      *string `json:"defaultRecheckMode"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return p
	}
	if parsed.Locale != nil && *parsed.Locale != "" {
		p.Locale = *parsed.Locale
	}
	if parsed.ProviderID != nil {
		p.ProviderID = *parsed.ProviderID
	}
	if parsed.PaperProviderID != nil {
		p.PaperProviderID = *parsed.PaperProviderID
	}
	if parsed.HelperProviderID != nil {
		p.HelperProviderID = *parsed.HelperProviderID
	}
	if parsed.RecheckProviderID != nil {
		p.RecheckProviderID = *parsed.RecheckProviderID
	}
	if parsed.EmbeddingMode != nil && *parsed.EmbeddingMode != "" {
		p.EmbeddingMode = *parsed.EmbeddingMode
	}
	if parsed.EmbeddingProviderID != nil {
		p.EmbeddingProviderID = *parsed.EmbeddingProviderID
	}
	if parsed.DefaultGradePromptID != nil {
		p.DefaultGradePromptID = *parsed.DefaultGradePromptID
	}
	if parsed.DefaultExtractPromptID != nil {
		p.DefaultExtractPromptID = *parsed.DefaultExtractPromptID
	}
	if parsed.DefaultHighRes != nil {
		p.DefaultHighRes = *parsed.DefaultHighRes
	}
	if parsed.DefaultSolveBeforeGrade != nil {
		p.DefaultSolveBeforeGrade = *parsed.DefaultSolveBeforeGrade
	}
	if parsed.DefaultRecheckMode != nil && *parsed.DefaultRecheckMode != "" {
		p.DefaultRecheckMode = *parsed.DefaultRecheckMode
	}
	return p
}

// ClassView matches @hongbi/schema classRoom.
type ClassView struct {
	ID        string `json:"id"`
	OwnerID   string `json:"ownerId"`
	Name      string `json:"name"`
	Code      string `json:"code"`
	CreatedAt string `json:"createdAt"`
}

// UserView matches @hongbi/schema user (password_hash strictly omitted, prefs defaulted).
type UserView struct {
	DisplayName        string    `json:"displayName,omitempty"`
	AllowPasswordReset bool      `json:"allowPasswordReset"`
	ID                 string    `json:"id"`
	Username           string    `json:"username"`
	Role               string    `json:"role"`
	Disabled           bool      `json:"disabled"`
	Prefs              UserPrefs `json:"prefs"`
	CreatedAt          string    `json:"createdAt"`
}

// ClassStudentMistakesSummary matches ClassStudentMistakesResponse.summary.
type ClassStudentMistakesSummary struct {
	TotalCount     int `json:"totalCount"`
	ReturnedCount  int `json:"returnedCount"`
	CorrectedCount int `json:"correctedCount"`
	PendingCount   int `json:"pendingCount"`
	MasteredCount  int `json:"masteredCount"`
}

// ClassStudentMistakeItem matches @hongbi/schema classStudentMistakeItem.
type ClassStudentMistakeItem struct {
	Attempts                 []history.Attempt `json:"attempts,omitempty"`
	QuestionResultID         string            `json:"questionResultId"`
	QuestionID               *string           `json:"questionId"`
	AttemptCount             int32             `json:"attemptCount"`
	TeacherMistakeID         *string           `json:"teacherMistakeId"`
	PaperQuestionID          *string           `json:"paperQuestionId"`
	Title                    string            `json:"title"`
	QuestionNo               string            `json:"questionNo"`
	Page                     *int32            `json:"page"`
	Verdict                  string            `json:"verdict"`
	ErrorTag                 *string           `json:"errorTag"`
	StemLatex                string            `json:"stemLatex"`
	StudentWrongLatex        string            `json:"studentWrongLatex"`
	AnalysisLatex            string            `json:"analysisLatex"`
	Comment                  string            `json:"comment"`
	FigureSvg                *string           `json:"figureSvg"`
	FigureMode               string            `json:"figureMode"`
	HasFigureImage           bool              `json:"hasFigureImage"`
	FigureImageURL           *string           `json:"figureImageUrl"`
	Parts                    json.RawMessage   `json:"parts"`
	OptionsJson              json.RawMessage   `json:"optionsJson"`
	StructuredOptions        json.RawMessage   `json:"structuredOptions"`
	OptionLayout             string            `json:"optionLayout"`
	FigureKind               string            `json:"figureKind"`
	AnswerSource             string            `json:"answerSource"`
	AnswerSliceURL           *string           `json:"answerSliceUrl"`
	BatchID                  string            `json:"batchId"`
	BatchTitle               string            `json:"batchTitle"`
	SubmissionID             string            `json:"submissionId"`
	Score                    *float64          `json:"score"`
	MaxScore                 float64           `json:"maxScore"`
	CreatedAt                string            `json:"createdAt"`
	Returned                 bool              `json:"returned"`
	StudentCorrected         bool              `json:"studentCorrected"`
	StudentMastered          bool              `json:"studentMastered"`
	CorrectionCount          int               `json:"correctionCount"`
	LatestCorrectionAt       *string           `json:"latestCorrectionAt"`
	LatestCorrectionAnswer   *string           `json:"latestCorrectionAnswer"`
	LatestCorrectionNote     *string           `json:"latestCorrectionNote"`
	LatestCorrectionHasImage bool              `json:"latestCorrectionHasImage"`
	LatestAiVerdict          *string           `json:"latestAiVerdict"`
	LatestAiSummary          *string           `json:"latestAiSummary"`
}

// ClassMistakeDiagnostics surfaces why a class mistake view may be empty (pending review or unbound scans).
type ClassMistakeDiagnostics struct {
	PendingReviewSubmissions int    `json:"pendingReviewSubmissions"`
	PendingReviewBatches     int    `json:"pendingReviewBatches"`
	FirstPendingBatchID      string `json:"firstPendingBatchId"`
	UnboundSubmissions       int    `json:"unboundSubmissions"`
}

// ClassStudentMistakesResponse matches GET /api/classes/:id/students/:studentId/mistakes.
type ClassStudentMistakesResponse struct {
	DisplayName     string                      `json:"displayName,omitempty"`
	ClassID         string                      `json:"classId"`
	ClassName       string                      `json:"className"`
	StudentID       string                      `json:"studentId"`
	StudentUsername string                      `json:"studentUsername"`
	Summary         ClassStudentMistakesSummary `json:"summary"`
	Diagnostics     *ClassMistakeDiagnostics    `json:"diagnostics,omitempty"`
	Items           []ClassStudentMistakeItem   `json:"items"`
}

// AssignmentCounts matches @hongbi/schema assignmentCounts.
type AssignmentCounts struct {
	StudentCount     int `json:"studentCount"`
	SubmittedCount   int `json:"submittedCount"`
	GradingCount     int `json:"gradingCount"`
	GradedCount      int `json:"gradedCount"`
	NeedsReviewCount int `json:"needsReviewCount"`
	ReturnedCount    int `json:"returnedCount"`
}

// AssignmentBatchSummary matches @hongbi/schema assignmentBatchSummary.
type AssignmentBatchSummary struct {
	ID               string  `json:"id"`
	Title            string  `json:"title"`
	PaperID          *string `json:"paperId"`
	ProviderID       *string `json:"providerId"`
	PromptTemplateID *string `json:"promptTemplateId"`
	HighRes          bool    `json:"highRes"`
	SolveBeforeGrade bool    `json:"solveBeforeGrade"`
	RecheckMode      string  `json:"recheckMode"`
	Published        bool    `json:"published"`
	ShowAnswers      bool    `json:"showAnswers"`
	ReferenceText    string  `json:"referenceText"`
	Instructions     string  `json:"instructions"`
}

// AssignmentSummaryView matches @hongbi/schema assignmentSummaryView.
type AssignmentSummaryView struct {
	HasQuestionSnapshot   bool             `json:"hasQuestionSnapshot"`
	QuestionSnapshotCount int              `json:"questionSnapshotCount"`
	ID                    string           `json:"id"`
	OwnerID               string           `json:"ownerId"`
	ClassID               string           `json:"classId"`
	BatchID               string           `json:"batchId"`
	Title                 string           `json:"title"`
	Description           string           `json:"description"`
	Attachments           []SourceAsset    `json:"attachments"`
	DueAt                 *string          `json:"dueAt"`
	AllowLate             bool             `json:"allowLate"`
	AllowResubmit         bool             `json:"allowResubmit"`
	Status                string           `json:"status"`
	CreatedAt             string           `json:"createdAt"`
	UpdatedAt             string           `json:"updatedAt"`
	ClassName             string           `json:"className"`
	PaperID               *string          `json:"paperId"`
	ShowAnswers           bool             `json:"showAnswers"`
	Counts                AssignmentCounts `json:"counts"`
}

// AssignmentRosterRow matches @hongbi/schema assignmentRosterRow.
type AssignmentRosterRow struct {
	DisplayName      string   `json:"displayName,omitempty"`
	StudentID        string   `json:"studentId"`
	Username         string   `json:"username"`
	State            string   `json:"state"`
	Revision         int32    `json:"revision"`
	FileCount        int      `json:"fileCount"`
	Note             string   `json:"note"`
	IsLate           bool     `json:"isLate"`
	SubmittedAt      *string  `json:"submittedAt"`
	ReturnedAt       *string  `json:"returnedAt"`
	TeacherNote      string   `json:"teacherNote"`
	SubmissionID     *string  `json:"submissionId"`
	SubmissionStatus *string  `json:"submissionStatus"`
	TotalScore       *float64 `json:"totalScore"`
	MaxScore         *float64 `json:"maxScore"`
	NeedsReviewCount int32    `json:"needsReviewCount"`
	SubmissionError  *string  `json:"submissionError"`
}

// AssignmentDetailView matches @hongbi/schema assignmentDetailView.
type AssignmentDetailView struct {
	HasQuestionSnapshot   bool                   `json:"hasQuestionSnapshot"`
	QuestionSnapshotCount int                    `json:"questionSnapshotCount"`
	ID                    string                 `json:"id"`
	OwnerID               string                 `json:"ownerId"`
	ClassID               string                 `json:"classId"`
	BatchID               string                 `json:"batchId"`
	Title                 string                 `json:"title"`
	Description           string                 `json:"description"`
	Attachments           []SourceAsset          `json:"attachments"`
	DueAt                 *string                `json:"dueAt"`
	AllowLate             bool                   `json:"allowLate"`
	AllowResubmit         bool                   `json:"allowResubmit"`
	Status                string                 `json:"status"`
	CreatedAt             string                 `json:"createdAt"`
	UpdatedAt             string                 `json:"updatedAt"`
	ClassName             string                 `json:"className"`
	ShowAnswers           bool                   `json:"showAnswers"`
	Batch                 AssignmentBatchSummary `json:"batch"`
	Counts                AssignmentCounts       `json:"counts"`
	Roster                []AssignmentRosterRow  `json:"roster"`
}

// ActionSkipEntry matches @hongbi/schema assignmentActionSkip.
type ActionSkipEntry struct {
	StudentID string `json:"studentId"`
	Reason    string `json:"reason"`
}

// GradeAssignmentResult matches POST /api/assignments/:id/grade response.
type GradeAssignmentResult struct {
	QueuedIDs []string          `json:"queuedIds"`
	Skipped   []ActionSkipEntry `json:"skipped"`
}

// ReturnAssignmentResult matches POST /api/assignments/:id/return response.
type ReturnAssignmentResult struct {
	ReturnedIDs []string          `json:"returnedIds"`
	Skipped     []ActionSkipEntry `json:"skipped"`
}
