// Package mistakesync provides the single transactional write kernel for
// propagating authoritative question updates and figure mutations to linked
// teacher and student mistake records.
package mistakesync

import "time"

// SyncMode selects which fields of linked mistakes are mutated.
type SyncMode string

const (
	// ModeFull synchronizes stem, analysis, figure fields, normalized_text, and optional teacher embedding.
	ModeFull SyncMode = "full"
	// ModeRecropStem updates stem figure_image_key while preserving compliant figure_svg.
	ModeRecropStem SyncMode = "recrop_stem"
	// ModeClearStem clears both figure_image_key and figure_svg on linked mistakes.
	ModeClearStem SyncMode = "clear_stem"
	// ModeRedrawSVG updates figure_svg to svg mode and clears residual raster figure_image_key to NULL.
	ModeRedrawSVG SyncMode = "redraw_svg"
	// ModeTouchOnly bumps updated_at (and binds question_id) without altering valid stem media.
	ModeTouchOnly SyncMode = "touch_only"
)

// EmbedFunc computes a pgvector literal (e.g. "[0.1,0.2,...]") and embedding_space
// for teacher-owned mistakes when normalized text changes during ModeFull sync.
type EmbedFunc func(seed string) (vectorLiteral string, embeddingSpace string)

// SyncQuestionParams specifies the authoritative question state and mutation mode
// for SyncLinkedQuestionMistakesTx.
type SyncQuestionParams struct {
	Mode                     SyncMode
	QuestionID               string
	TeacherOwnerID           string
	AffectedPaperQuestionIDs []string

	PoolStatus        string
	AnswerSource      string
	HasAnswerConflict bool
	MathWitnessStatus string
	IsPlaceholderStem bool
	StemLatex         string
	AnalysisLatex     string
	PartsJSON         []byte
	NormalizedText    string

	FigureKind     string
	FigureSvg      *string
	FigureImageKey *string
	FigureMode     string

	AutoLocalEmbed bool
	ComputeEmbed   EmbedFunc
	Now            time.Time
}

type lockedMistakeRow struct {
	ID                 string
	OwnerID            string
	QuestionID         *string
	PaperQuestionID    *string
	QuestionResultID   *string
	AnalysisLatex      string
	FigureSvg          *string
	FigureImageKey     *string
	FigureMode         string
	NormalizedText     string
	UpdatedAt          time.Time
	ResultQuestionID   *string
	HasBatch           bool
	BatchPublished     bool
	BatchShowAnswers   bool
	StudentInClass     bool
	HasAssignment      bool
	AssignmentReturned bool
}
