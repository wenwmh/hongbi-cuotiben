package classroom

import "encoding/json"

// SourceAsset matches @hongbi/schema sourceAsset.
type SourceAsset struct {
	Key    string `json:"key"`
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256,omitempty"`
}

// ClassView matches @hongbi/schema classRoom.
type ClassView struct {
	ID        string `json:"id"`
	OwnerID   string `json:"ownerId"`
	Name      string `json:"name"`
	Code      string `json:"code"`
	CreatedAt string `json:"createdAt"`
}

// UserView matches @hongbi/schema user (password_hash strictly omitted).
type UserView struct {
	ID        string          `json:"id"`
	Username  string          `json:"username"`
	Role      string          `json:"role"`
	Disabled  bool            `json:"disabled"`
	Prefs     json.RawMessage `json:"prefs"`
	CreatedAt string          `json:"createdAt"`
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
	QuestionResultID         string          `json:"questionResultId"`
	QuestionID               *string         `json:"questionId"`
	AttemptCount             int32           `json:"attemptCount"`
	TeacherMistakeID         *string         `json:"teacherMistakeId"`
	PaperQuestionID          *string         `json:"paperQuestionId"`
	Title                    string          `json:"title"`
	QuestionNo               string          `json:"questionNo"`
	Page                     *int32          `json:"page"`
	Verdict                  string          `json:"verdict"`
	ErrorTag                 *string         `json:"errorTag"`
	StemLatex                string          `json:"stemLatex"`
	StudentWrongLatex        string          `json:"studentWrongLatex"`
	AnalysisLatex            string          `json:"analysisLatex"`
	Comment                  string          `json:"comment"`
	FigureSvg                *string         `json:"figureSvg"`
	FigureMode               string          `json:"figureMode"`
	HasFigureImage           bool            `json:"hasFigureImage"`
	FigureImageURL           *string         `json:"figureImageUrl"`
	Parts                    json.RawMessage `json:"parts"`
	OptionsJson              json.RawMessage `json:"optionsJson"`
	StructuredOptions        json.RawMessage `json:"structuredOptions"`
	OptionLayout             string          `json:"optionLayout"`
	FigureKind               string          `json:"figureKind"`
	AnswerSource             string          `json:"answerSource"`
	AnswerSliceURL           *string         `json:"answerSliceUrl"`
	BatchID                  string          `json:"batchId"`
	BatchTitle               string          `json:"batchTitle"`
	SubmissionID             string          `json:"submissionId"`
	Score                    *float64        `json:"score"`
	MaxScore                 float64         `json:"maxScore"`
	CreatedAt                string          `json:"createdAt"`
	Returned                 bool            `json:"returned"`
	StudentCorrected         bool            `json:"studentCorrected"`
	StudentMastered          bool            `json:"studentMastered"`
	CorrectionCount          int             `json:"correctionCount"`
	LatestCorrectionAt       *string         `json:"latestCorrectionAt"`
	LatestCorrectionAnswer   *string         `json:"latestCorrectionAnswer"`
	LatestCorrectionNote     *string         `json:"latestCorrectionNote"`
	LatestCorrectionHasImage bool            `json:"latestCorrectionHasImage"`
	LatestAiVerdict          *string         `json:"latestAiVerdict"`
	LatestAiSummary          *string         `json:"latestAiSummary"`
}

// ClassStudentMistakesResponse matches GET /api/classes/:id/students/:studentId/mistakes.
type ClassStudentMistakesResponse struct {
	ClassID         string                      `json:"classId"`
	ClassName       string                      `json:"className"`
	StudentID       string                      `json:"studentId"`
	StudentUsername string                      `json:"studentUsername"`
	Summary         ClassStudentMistakesSummary `json:"summary"`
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
	ID            string           `json:"id"`
	OwnerID       string           `json:"ownerId"`
	ClassID       string           `json:"classId"`
	BatchID       string           `json:"batchId"`
	Title         string           `json:"title"`
	Description   string           `json:"description"`
	Attachments   []SourceAsset    `json:"attachments"`
	DueAt         *string          `json:"dueAt"`
	AllowResubmit bool             `json:"allowResubmit"`
	Status        string           `json:"status"`
	CreatedAt     string           `json:"createdAt"`
	UpdatedAt     string           `json:"updatedAt"`
	ClassName     string           `json:"className"`
	PaperID       *string          `json:"paperId"`
	ShowAnswers   bool             `json:"showAnswers"`
	Counts        AssignmentCounts `json:"counts"`
}

// AssignmentRosterRow matches @hongbi/schema assignmentRosterRow.
type AssignmentRosterRow struct {
	StudentID        string   `json:"studentId"`
	Username         string   `json:"username"`
	State            string   `json:"state"`
	Revision         int32    `json:"revision"`
	FileCount        int      `json:"fileCount"`
	Note             string   `json:"note"`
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
	ID            string                 `json:"id"`
	OwnerID       string                 `json:"ownerId"`
	ClassID       string                 `json:"classId"`
	BatchID       string                 `json:"batchId"`
	Title         string                 `json:"title"`
	Description   string                 `json:"description"`
	Attachments   []SourceAsset          `json:"attachments"`
	DueAt         *string                `json:"dueAt"`
	AllowResubmit bool                   `json:"allowResubmit"`
	Status        string                 `json:"status"`
	CreatedAt     string                 `json:"createdAt"`
	UpdatedAt     string                 `json:"updatedAt"`
	ClassName     string                 `json:"className"`
	ShowAnswers   bool                   `json:"showAnswers"`
	Batch         AssignmentBatchSummary `json:"batch"`
	Counts        AssignmentCounts       `json:"counts"`
	Roster        []AssignmentRosterRow  `json:"roster"`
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
