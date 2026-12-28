package classroom

import (
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

// StudentClassView matches @hongbi/schema studentClassView.
type StudentClassView struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Code            string `json:"code"`
	TeacherUsername string `json:"teacherUsername"`
	JoinedAt        string `json:"joinedAt"`
}

// JoinClassSummary matches JoinClassResponse.class.
type JoinClassSummary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Code string `json:"code"`
}

// JoinClassResponse matches POST /api/student/classes/join response.
type JoinClassResponse struct {
	Joined        bool             `json:"joined"`
	AlreadyMember bool             `json:"alreadyMember"`
	Class         JoinClassSummary `json:"class"`
}

// StudentAssetMeta matches @hongbi/schema studentAssetMeta.
type StudentAssetMeta struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
	Mime  string `json:"mime"`
	Bytes int64  `json:"bytes"`
}

// StudentAssignmentListItem matches @hongbi/schema studentAssignmentListItem.
type StudentAssignmentListItem struct {
	ID              string   `json:"id"`
	ClassID         string   `json:"classId"`
	ClassName       string   `json:"className"`
	Title           string   `json:"title"`
	Description     string   `json:"description"`
	DueAt           *string  `json:"dueAt"`
	AllowLate       bool     `json:"allowLate"`
	AllowResubmit   bool     `json:"allowResubmit"`
	Status          string   `json:"status"`
	AttachmentCount int32    `json:"attachmentCount"`
	CreatedAt       string   `json:"createdAt"`
	State           string   `json:"state"`
	IsLate          bool     `json:"isLate"`
	Revision        int32    `json:"revision"`
	FileCount       int32    `json:"fileCount"`
	SubmittedAt     *string  `json:"submittedAt"`
	TotalScore      *float64 `json:"totalScore"`
	MaxScore        *float64 `json:"maxScore"`
	ReturnedAt      *string  `json:"returnedAt"`
	TeacherNote     *string  `json:"teacherNote"`
}

// StudentSubmissionSummary matches StudentAssignmentDetailView.submission.
type StudentSubmissionSummary struct {
	ID          string             `json:"id"`
	Revision    int32              `json:"revision"`
	State       string             `json:"state"`
	Note        string             `json:"note"`
	IsLate      bool               `json:"isLate"`
	SubmittedAt string             `json:"submittedAt"`
	Files       []StudentAssetMeta `json:"files"`
}

// StudentSubmitResponse matches POST /api/student/assignments/:id/submit response.
type StudentSubmitResponse struct {
	ID           string             `json:"id"`
	AssignmentID string             `json:"assignmentId"`
	Revision     int32              `json:"revision"`
	State        string             `json:"state"`
	Note         string             `json:"note"`
	IsLate       bool               `json:"isLate"`
	AllowLate    bool               `json:"allowLate"`
	SubmittedAt  string             `json:"submittedAt"`
	Files        []StudentAssetMeta `json:"files"`
}

// StudentFeedbackResult matches @hongbi/schema studentAssignmentFeedbackResult.
type StudentFeedbackResult struct {
	ID                 string          `json:"id"`
	QuestionID         *string         `json:"questionId"`
	QuestionNo         string          `json:"questionNo"`
	Page               int32           `json:"page"`
	Pages              json.RawMessage `json:"pages"`
	AnchorY            *float64        `json:"anchorY"`
	SelectedOption     *string         `json:"selectedOption"`
	PartResults        json.RawMessage `json:"partResults"`
	Verdict            string          `json:"verdict"`
	Score              *float64        `json:"score"`
	MaxScore           float64         `json:"maxScore"`
	StudentAnswerLatex string          `json:"studentAnswerLatex"`
	Comment            string          `json:"comment"`
	StepScores         json.RawMessage `json:"stepScores"`
	ErrorTag           *string         `json:"errorTag"`
	StemLatex          string          `json:"stemLatex"`
	OptionsJson        json.RawMessage `json:"optionsJson"`
	StructuredOptions  json.RawMessage `json:"structuredOptions"`
	OptionLayout       string          `json:"optionLayout"`
	Parts              json.RawMessage `json:"parts"`
	FigureKind         string          `json:"figureKind"`
	AnswerSource       string          `json:"answerSource"`
	FigureSvg          *string         `json:"figureSvg"`
	FigureImageURL     *string         `json:"figureImageUrl"`
	AnswerLatex        string          `json:"answerLatex"`
	AnalysisLatex      string          `json:"analysisLatex"`
	Rubric             json.RawMessage `json:"rubric"`
	AnswerSliceURL     *string         `json:"answerSliceUrl"`
}

// StudentAssignmentFeedback matches @hongbi/schema studentAssignmentFeedback.
type StudentAssignmentFeedback struct {
	TotalScore  *float64                `json:"totalScore"`
	MaxScore    *float64                `json:"maxScore"`
	TeacherNote string                  `json:"teacherNote"`
	ReturnedAt  *string                 `json:"returnedAt"`
	PageCount   int32                   `json:"pageCount"`
	ShowAnswers bool                    `json:"showAnswers"`
	Results     []StudentFeedbackResult `json:"results"`
}

// StudentAssignmentDetailView matches @hongbi/schema studentAssignmentDetailView.
type StudentAssignmentDetailView struct {
	QuestionSnapshot []snapshotQuestion         `json:"questionSnapshot,omitempty"`
	ID               string                     `json:"id"`
	ClassID          string                     `json:"classId"`
	ClassName        string                     `json:"className"`
	Title            string                     `json:"title"`
	Description      string                     `json:"description"`
	DueAt            *string                    `json:"dueAt"`
	AllowLate        bool                       `json:"allowLate"`
	AllowResubmit    bool                       `json:"allowResubmit"`
	Status           string                     `json:"status"`
	CreatedAt        string                     `json:"createdAt"`
	UpdatedAt        string                     `json:"updatedAt"`
	Attachments      []StudentAssetMeta         `json:"attachments"`
	State            string                     `json:"state"`
	IsLate           bool                       `json:"isLate"`
	CanSubmit        bool                       `json:"canSubmit"`
	Submission       *StudentSubmissionSummary  `json:"submission"`
	Feedback         *StudentAssignmentFeedback `json:"feedback"`
}

// CorrectionRecord matches persisted JSONB items in mistakes.corrections.
type CorrectionRecord struct {
	CreatedAt string          `json:"createdAt"`
	Answer    string          `json:"answer"`
	Note      *string         `json:"note,omitempty"`
	ImageKey  *string         `json:"imageKey,omitempty"`
	ImageMime *string         `json:"imageMime,omitempty"`
	AiReview  json.RawMessage `json:"aiReview,omitempty"`
}

// StudentCorrectionView matches @hongbi/schema studentMistakeCorrectionView.
type StudentCorrectionView struct {
	Index     int             `json:"index"`
	CreatedAt string          `json:"createdAt"`
	Answer    string          `json:"answer"`
	Note      *string         `json:"note,omitempty"`
	HasImage  bool            `json:"hasImage"`
	ImageMime *string         `json:"imageMime"`
	AiReview  json.RawMessage `json:"aiReview,omitempty"`
}

// StudentMistakeSource matches @hongbi/schema studentMistakeSource.
type StudentMistakeSource struct {
	ClassID          *string `json:"classId"`
	ClassName        string  `json:"className"`
	AssignmentID     *string `json:"assignmentId"`
	AssignmentTitle  string  `json:"assignmentTitle"`
	QuestionResultID *string `json:"questionResultId"`
	QuestionNo       string  `json:"questionNo"`
	Page             *int32  `json:"page"`
	ShowAnswers      bool    `json:"showAnswers"`
}

// MistakeMatchMeta matches @hongbi/schema mistakeMatchMeta.
type MistakeMatchMeta struct {
	Score        int      `json:"score"`
	Tier         string   `json:"tier"`
	Label        string   `json:"label"`
	Channels     []string `json:"channels"`
	MatchedTerms []string `json:"matchedTerms"`
}

// StudentMistakeView matches @hongbi/schema studentMistakeView.
type StudentMistakeView struct {
	BodyFallback      bool                    `json:"bodyFallback"`
	AnswerLatex       string                  `json:"answerLatex,omitempty"`
	Rubric            []history.RubricItem    `json:"rubric,omitempty"`
	FigureImageURL    *string                 `json:"figureImageUrl,omitempty"`
	StemSource        string                  `json:"stemSource"`
	Attempts          []history.Attempt       `json:"attempts"`
	ID                string                  `json:"id"`
	QuestionID        *string                 `json:"questionId"`
	AttemptCount      int32                   `json:"attemptCount"`
	Title             string                  `json:"title"`
	StemLatex         string                  `json:"stemLatex"`
	StudentWrongLatex string                  `json:"studentWrongLatex"`
	AnalysisLatex     string                  `json:"analysisLatex"`
	FigureSvg         *string                 `json:"figureSvg"`
	HasFigureImage    bool                    `json:"hasFigureImage"`
	FigureMode        string                  `json:"figureMode"`
	Parts             json.RawMessage         `json:"parts"`
	OptionsJson       json.RawMessage         `json:"optionsJson"`
	StructuredOptions json.RawMessage         `json:"structuredOptions"`
	OptionLayout      string                  `json:"optionLayout"`
	FigureKind        string                  `json:"figureKind"`
	AnswerSource      string                  `json:"answerSource"`
	AnswerSliceURL    *string                 `json:"answerSliceUrl"`
	Favorite          bool                    `json:"favorite"`
	Mastered          bool                    `json:"mastered"`
	CorrectionCount   int                     `json:"correctionCount"`
	Corrected         bool                    `json:"corrected"`
	Corrections       []StudentCorrectionView `json:"corrections"`
	Source            *StudentMistakeSource   `json:"source"`
	MatchMeta         *MistakeMatchMeta       `json:"matchMeta,omitempty"`
	CreatedAt         string                  `json:"createdAt"`
	UpdatedAt         string                  `json:"updatedAt"`
}
