package grader

import "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"

const (
	MaxScoreLimit             = 100000.0
	StudentStepMaxChars       = 4000
	StudentStepsMaxTotalChars = 24000
	MaxRecheckPerSubmission   = 30
	RegradeSingleMaxPages     = 6
	RegradeSingleMaxBytes     = 20_000_000
	CrossWindowReviewNote     = "跨页窗口检测到续页或判分分歧，请核对完整作答或一键重批"
	ISOTimeMillis             = "2006-01-02T15:04:05.000Z"
)

// AnswerRegion matches @hongbi/schema answerRegion.
type AnswerRegion struct {
	Page    int        `json:"page"`
	BBox    [4]float64 `json:"bbox"`
	Kind    string     `json:"kind"` // "work" | "annotated_figure"
	Source  string     `json:"source,omitempty"`
	Warning string     `json:"warning,omitempty"`
}

// StepScoreItem matches @hongbi/schema stepScoreItem.
type StepScoreItem struct {
	StepID   string  `json:"stepId,omitempty"`
	Step     string  `json:"step"`
	Score    float64 `json:"score"`
	MaxScore float64 `json:"maxScore"`
	Note     string  `json:"note"`
}

// RubricItem matches @hongbi/schema rubricItem.
type RubricItem struct {
	ID     string  `json:"id"`
	Step   string  `json:"step"`
	Points float64 `json:"points"`
	Rule   string  `json:"rule"`
}

// StandardPartItem represents one sub-question inside a composite parent standard.
type StandardPartItem struct {
	ID            string       `json:"id,omitempty"`
	PartNo        string       `json:"partNo"`
	Kind          string       `json:"kind,omitempty"`
	MaxScore      float64      `json:"maxScore"`
	StemLatex     string       `json:"stemLatex"`
	AnswerLatex   string       `json:"answerLatex,omitempty"`
	AnalysisLatex string       `json:"analysisLatex,omitempty"`
	Rubric        []RubricItem `json:"rubric,omitempty"`
}

// StandardItem represents a formal paper question or solved draft standard passed to grading/recheck.
type StandardItem struct {
	PaperItemID        string             `json:"slotId,omitempty"`
	Page               int                `json:"page,omitempty"`
	No                 string             `json:"no"`
	Kind               string             `json:"kind,omitempty"`
	MaxScore           float64            `json:"maxScore"`
	StemLatex          string             `json:"stemLatex"`
	AnswerLatex        string             `json:"answerLatex"`
	AnalysisLatex      string             `json:"analysisLatex"`
	Rubric             []RubricItem       `json:"rubric,omitempty"`
	Parts              []StandardPartItem `json:"parts,omitempty"`
	AnswerSource       string             `json:"-"`
	HasConflict        bool               `json:"-"`
	UnverifiedGeometry bool               `json:"-"`
}

// GradedPartResult matches @hongbi/schema partResult.
type GradedPartResult struct {
	PartID             string          `json:"partId,omitempty"`
	PartNo             string          `json:"partNo"`
	Verdict            string          `json:"verdict"`
	Score              *float64        `json:"score"`
	MaxScore           float64         `json:"maxScore"`
	StudentAnswerLatex string          `json:"studentAnswerLatex"`
	StudentSteps       []string        `json:"studentSteps"`
	StepScores         []StepScoreItem `json:"stepScores"`
	ErrorTag           *string         `json:"errorTag"`
	Comment            string          `json:"comment"`
}

// AICallUsage matches @hongbi/schema aiCallUsage.
type AICallUsage struct {
	CallID            string   `json:"callId"`
	DurationMs        int64    `json:"durationMs"`
	InputTokens       int64    `json:"inputTokens"`
	CachedInputTokens *int64   `json:"cachedInputTokens,omitempty"`
	OutputTokens      int64    `json:"outputTokens"`
	CostUsd           *float64 `json:"costUsd,omitempty"`
}

// AIMeta matches @hongbi/schema aiMeta.
type AIMeta struct {
	CallID            string               `json:"callId,omitempty"`
	Model             string               `json:"model"`
	DurationMs        int64                `json:"durationMs"`
	InputTokens       int64                `json:"inputTokens"`
	CachedInputTokens *int64               `json:"cachedInputTokens,omitempty"`
	OutputTokens      int64                `json:"outputTokens"`
	CostUsd           *float64             `json:"costUsd,omitempty"`
	ToolCalls         []agent.ToolCallMeta `json:"toolCalls,omitempty"`
	ExtraCalls        []AICallUsage        `json:"extraCalls,omitempty"`
	PositionWarning   string               `json:"positionWarning,omitempty"`
}

// QuestionRecheck matches @hongbi/schema questionRecheck (z.strictObject).
// PartResults & AuditReason are persisted in dedicated 0018 columns so recheck JSONB never emits unknown keys (#102 P0-4).
type QuestionRecheck struct {
	Evidence    ReviewEvidence     `json:"-"`
	Status      string             `json:"status"` // "agreed" | "pending" | "kept_primary" | "adopted_recheck"
	Model       string             `json:"model"`
	Agreed      bool               `json:"agreed"`
	Verdict     string             `json:"verdict"`
	Score       *float64           `json:"score"`
	MaxScore    float64            `json:"maxScore"`
	StepScores  []StepScoreItem    `json:"stepScores"`
	ErrorTag    *string            `json:"errorTag"`
	Issues      []string           `json:"issues"`
	Comment     string             `json:"comment"`
	AIMeta      *AIMeta            `json:"aiMeta"`
	CheckedAt   string             `json:"checkedAt"`
	ResolvedAt  *string            `json:"resolvedAt"`
	PartResults []GradedPartResult `json:"-"`
	AuditReason string             `json:"-"`
}

// GradedQuestion is the in-memory graded result matching packages/pi-grader/src/grading.ts GradedQuestion.
type GradedQuestion struct {
	AIMeta                   *AIMeta            `json:"aiMeta"`
	PaperItemID              string             `json:"paperItemId,omitempty"`
	QuestionNo               string             `json:"questionNo"`
	Page                     int                `json:"page"`
	Pages                    []int              `json:"pages,omitempty"`
	AnchorY                  *float64           `json:"anchorY"`
	AnswerRegions            []AnswerRegion     `json:"answerRegions,omitempty"`
	SelectedOption           *string            `json:"selectedOption,omitempty"`
	PartResults              []GradedPartResult `json:"partResults,omitempty"`
	Verdict                  string             `json:"verdict"`
	Score                    *float64           `json:"score"`
	MaxScore                 float64            `json:"maxScore"`
	Status                   string             `json:"status"` // "ok" | "needs_review"
	PrimaryStatus            string             `json:"primaryStatus,omitempty"`
	StudentAnswerLatex       string             `json:"studentAnswerLatex"`
	StudentSteps             []string           `json:"studentSteps,omitempty"`
	StepScores               []StepScoreItem    `json:"stepScores,omitempty"`
	StepScoresOverridden     bool               `json:"stepScoresOverridden"`
	ErrorTag                 *string            `json:"errorTag"`
	Comment                  string             `json:"comment"`
	WrongExcerptLatex        *string            `json:"wrongExcerptLatex"`
	FigureBBox               *[4]float64        `json:"figureBbox,omitempty"`
	FigurePage               *int               `json:"figurePage,omitempty"`
	QuestionToTeacher        string             `json:"questionToTeacher,omitempty"`
	Alternatives             []ReadingOption    `json:"alternatives,omitempty"`
	Recheck                  *QuestionRecheck   `json:"recheck,omitempty"`
	HasIncompletePages       bool               `json:"-"`
	PageOverflowed           bool               `json:"-"`
	DroppedPages             []int              `json:"-"`
	PositionWarning          string             `json:"-"`
	SameWindowDuplicateCount int                `json:"-"`
	HardGateReason           string             `json:"-"`
	FocusPartNos             []string           `json:"-"`
}

// DraftStandardQuestion matches @hongbi/schema draftStandardQuestion with immutable slot_id & trust metadata.
type DraftStandardQuestion struct {
	SlotID           string       `json:"slotId,omitempty"`
	No               string       `json:"no"`
	Kind             string       `json:"kind"`
	MaxScore         float64      `json:"maxScore"`
	StemLatex        string       `json:"stemLatex"`
	AnswerLatex      string       `json:"answerLatex"`
	AnalysisLatex    string       `json:"analysisLatex"`
	AnswerSource     string       `json:"answerSource,omitempty"`
	TeacherConfirmed bool         `json:"teacherConfirmed,omitempty"`
	Rubric           []RubricItem `json:"rubric"`
}

// DraftStandard matches @hongbi/schema draftStandard with pre-batch anchor confirmation metadata.
type DraftStandard struct {
	Status              string                  `json:"status"` // "solving" | "needs_confirmation" | "ready" | "failed"
	SourceSubmissionID  *string                 `json:"sourceSubmissionId"`
	SolvingToken        *string                 `json:"solvingToken"`
	SolvingOwner        *string                 `json:"solvingOwner"`
	SolvingStartedAt    *string                 `json:"solvingStartedAt"`
	GeneratedAt         *string                 `json:"generatedAt"`
	UpdatedAt           string                  `json:"updatedAt"`
	Error               *string                 `json:"error"`
	RequireConfirmation bool                    `json:"requireConfirmation,omitempty"`
	NeedsConfirmation   bool                    `json:"needsConfirmation,omitempty"`
	AnchorBlockers      []string                `json:"anchorBlockers,omitempty"`
	Questions           []DraftStandardQuestion `json:"questions"`
}

// CalibrationExample matches @hongbi/schema calibrationExample.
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

// RegradeOptions matches question_results.regrade_options JSONB.
type RegradeOptions struct {
	RecheckOnly         bool                 `json:"recheckOnly,omitempty"`
	RequestID           *string              `json:"requestId,omitempty"`
	Instructions        string               `json:"instructions,omitempty"`
	PromptTemplateID    *string              `json:"promptTemplateId,omitempty"`
	CalibrationExamples []CalibrationExample `json:"calibrationExamples,omitempty"`
}
