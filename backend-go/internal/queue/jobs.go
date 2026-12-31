package queue

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
)

const (
	// QueueDefault handles general async jobs (paper extraction, grading, indexing, regrade).
	QueueDefault = river.QueueDefault
	// QueueAnchor isolates Solve-Before-Grade anchor jobs so they never deadlock behind grading slots.
	QueueAnchor = "anchor"

	// NotifyChannelProgress is the PostgreSQL LISTEN/NOTIFY channel for real-time progress events.
	NotifyChannelProgress = "hongbi_progress"
	// NotifyChannelBatchEvents is the dedicated PostgreSQL LISTEN/NOTIFY channel for batch/grading SSE events.
	NotifyChannelBatchEvents = "hongbi_batch_events"
)

// ProgressEvent mirrors the SSE progress payload shape used across papers/batches/submissions.
type ProgressEvent struct {
	Type      string         `json:"type"`
	ID        string         `json:"id"`
	Status    string         `json:"status"`
	Message   string         `json:"message,omitempty"`
	Payload   map[string]any `json:"payload,omitempty"`
	Timestamp string         `json:"timestamp"`
}

// ExtractPaperArgs enqueues paper extraction on QueueDefault.
// Accepts both camelCase (paperId/ownerId) and snake_case (paper_id/owner_id) JSON payloads.
type ExtractPaperArgs struct {
	PaperID string `json:"paperId"`
	OwnerID string `json:"ownerId,omitempty"`
}

func (ExtractPaperArgs) Kind() string { return "extract_paper" }

func (ExtractPaperArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 3,
	}
}

func (a *ExtractPaperArgs) UnmarshalJSON(data []byte) error {
	var raw struct {
		PaperID    string `json:"paperId"`
		PaperIDAlt string `json:"paper_id"`
		OwnerID    string `json:"ownerId"`
		OwnerIDAlt string `json:"owner_id"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	a.PaperID = raw.PaperID
	if a.PaperID == "" {
		a.PaperID = raw.PaperIDAlt
	}
	a.OwnerID = raw.OwnerID
	if a.OwnerID == "" {
		a.OwnerID = raw.OwnerIDAlt
	}
	return nil
}

// IndexVectorsArgs enqueues vector indexing on QueueDefault.
// Accepts questionIds, question_ids, single questionId/question_id, mistakeIds/mistake_ids, and paperId/paper_id.
type IndexVectorsArgs struct {
	BackfillSpace *string  `json:"backfillSpace,omitempty"`
	QuestionIDs   []string `json:"questionIds,omitempty"`
	MistakeIDs    []string `json:"mistakeIds,omitempty"`
	PaperID       string   `json:"paperId,omitempty"`
	OwnerID       string   `json:"ownerId,omitempty"`
	Force         bool     `json:"force,omitempty"`
}

func (IndexVectorsArgs) Kind() string { return "index_vectors" }

func (IndexVectorsArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 3,
	}
}

func (a *IndexVectorsArgs) UnmarshalJSON(data []byte) error {
	var raw struct {
		QuestionIDs    []string `json:"questionIds"`
		BackfillSpace  *string  `json:"backfillSpace"`
		QuestionIDsAlt []string `json:"question_ids"`
		QuestionID     string   `json:"questionId"`
		QuestionIDAlt  string   `json:"question_id"`
		MistakeIDs     []string `json:"mistakeIds"`
		MistakeIDsAlt  []string `json:"mistake_ids"`
		MistakeID      string   `json:"mistakeId"`
		MistakeIDAlt   string   `json:"mistake_id"`
		PaperID        string   `json:"paperId"`
		PaperIDAlt     string   `json:"paper_id"`
		OwnerID        string   `json:"ownerId"`
		OwnerIDAlt     string   `json:"owner_id"`
		Force          bool     `json:"force"`
		All            bool     `json:"all"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	seenQ := make(map[string]struct{})
	addQ := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seenQ[id]; ok {
			return
		}
		seenQ[id] = struct{}{}
		a.QuestionIDs = append(a.QuestionIDs, id)
	}
	for _, id := range raw.QuestionIDs {
		addQ(id)
	}
	for _, id := range raw.QuestionIDsAlt {
		addQ(id)
	}
	addQ(raw.QuestionID)
	addQ(raw.QuestionIDAlt)

	seenM := make(map[string]struct{})
	addM := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seenM[id]; ok {
			return
		}
		seenM[id] = struct{}{}
		a.MistakeIDs = append(a.MistakeIDs, id)
	}
	for _, id := range raw.MistakeIDs {
		addM(id)
	}
	for _, id := range raw.MistakeIDsAlt {
		addM(id)
	}
	addM(raw.MistakeID)
	addM(raw.MistakeIDAlt)

	a.PaperID = raw.PaperID
	if a.PaperID == "" {
		a.PaperID = raw.PaperIDAlt
	}
	a.OwnerID = raw.OwnerID
	if a.OwnerID == "" {
		a.OwnerID = raw.OwnerIDAlt
	}
	a.Force = raw.Force || raw.All
	a.BackfillSpace = raw.BackfillSpace
	return nil
}

// GradeSubmissionArgs enqueues submission grading on QueueDefault.
// Accepts both camelCase and snake_case JSON payloads.
type GradeSubmissionArgs struct {
	SubmissionID string `json:"submissionId"`
	BatchID      string `json:"batchId"`
	RunID        string `json:"runId,omitempty"`
}

func (GradeSubmissionArgs) Kind() string { return "grade_submission" }

func (GradeSubmissionArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 4,
	}
}

func (a *GradeSubmissionArgs) UnmarshalJSON(data []byte) error {
	var raw struct {
		SubmissionID    string `json:"submissionId"`
		SubmissionIDAlt string `json:"submission_id"`
		BatchID         string `json:"batchId"`
		BatchIDAlt      string `json:"batch_id"`
		RunID           string `json:"runId"`
		RunIDAlt        string `json:"run_id"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	a.SubmissionID = raw.SubmissionID
	if a.SubmissionID == "" {
		a.SubmissionID = raw.SubmissionIDAlt
	}
	a.BatchID = raw.BatchID
	if a.BatchID == "" {
		a.BatchID = raw.BatchIDAlt
	}
	a.RunID = raw.RunID
	if a.RunID == "" {
		a.RunID = raw.RunIDAlt
	}
	return nil
}

// SolveAnchorArgs enqueues Solve-Before-Grade anchor generation on QueueAnchor (isolated from QueueDefault).
// Accepts both camelCase and snake_case JSON payloads.
type SolveAnchorArgs struct {
	BatchID      string `json:"batchId"`
	SubmissionID string `json:"submissionId"`
	Token        string `json:"token,omitempty"`
}

func (SolveAnchorArgs) Kind() string { return "solve_anchor" }

func (SolveAnchorArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueAnchor,
		MaxAttempts: 4,
	}
}

func (a *SolveAnchorArgs) UnmarshalJSON(data []byte) error {
	var raw struct {
		BatchID         string `json:"batchId"`
		BatchIDAlt      string `json:"batch_id"`
		SubmissionID    string `json:"submissionId"`
		SubmissionIDAlt string `json:"submission_id"`
		Token           string `json:"token"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	a.BatchID = raw.BatchID
	if a.BatchID == "" {
		a.BatchID = raw.BatchIDAlt
	}
	a.SubmissionID = raw.SubmissionID
	if a.SubmissionID == "" {
		a.SubmissionID = raw.SubmissionIDAlt
	}
	a.Token = raw.Token
	return nil
}

// RegradeQuestionArgs enqueues single-question regrading on QueueDefault.
// Accepts both camelCase and snake_case JSON payloads.
type RegradeQuestionArgs struct {
	ResultID         string  `json:"resultId"`
	BatchID          string  `json:"batchId"`
	SubmissionID     string  `json:"submissionId"`
	RequestID        string  `json:"requestId,omitempty"`
	Instructions     string  `json:"instructions,omitempty"`
	PromptTemplateID *string `json:"promptTemplateId"`
}

func (RegradeQuestionArgs) Kind() string { return "regrade_question" }

func (RegradeQuestionArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 2,
	}
}

func (a *RegradeQuestionArgs) UnmarshalJSON(data []byte) error {
	var raw struct {
		ResultID            string  `json:"resultId"`
		ResultIDAlt         string  `json:"result_id"`
		BatchID             string  `json:"batchId"`
		BatchIDAlt          string  `json:"batch_id"`
		SubmissionID        string  `json:"submissionId"`
		SubmissionIDAlt     string  `json:"submission_id"`
		RequestID           string  `json:"requestId"`
		RequestIDAlt        string  `json:"request_id"`
		Instructions        string  `json:"instructions"`
		PromptTemplateID    *string `json:"promptTemplateId"`
		PromptTemplateIDAlt *string `json:"prompt_template_id"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	a.ResultID = raw.ResultID
	if a.ResultID == "" {
		a.ResultID = raw.ResultIDAlt
	}
	a.BatchID = raw.BatchID
	if a.BatchID == "" {
		a.BatchID = raw.BatchIDAlt
	}
	a.SubmissionID = raw.SubmissionID
	if a.SubmissionID == "" {
		a.SubmissionID = raw.SubmissionIDAlt
	}
	a.RequestID = raw.RequestID
	if a.RequestID == "" {
		a.RequestID = raw.RequestIDAlt
	}
	a.Instructions = raw.Instructions
	a.PromptTemplateID = raw.PromptTemplateID
	if a.PromptTemplateID == nil {
		a.PromptTemplateID = raw.PromptTemplateIDAlt
	}
	return nil
}

// ProgressPulseArgs is a lightweight transactional job used by health/pipeline workflows
// to emit a PostgreSQL NOTIFY event after River workers pick up a committed transaction.
type ProgressPulseArgs struct {
	Channel string        `json:"channel"`
	Event   ProgressEvent `json:"event"`
}

func (ProgressPulseArgs) Kind() string { return "progress_pulse" }

func (ProgressPulseArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 3,
	}
}

// ProgressPulseWorker executes ProgressPulseArgs and broadcasts via PG NOTIFY.
type ProgressPulseWorker struct {
	river.WorkerDefaults[ProgressPulseArgs]
	Pool *pgxpool.Pool
}

func (w *ProgressPulseWorker) Work(ctx context.Context, job *river.Job[ProgressPulseArgs]) error {
	ch := job.Args.Channel
	if ch == "" {
		ch = NotifyChannelProgress
	}
	ev := job.Args.Event
	if ev.Timestamp == "" {
		ev.Timestamp = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	}
	raw, err := json.Marshal(ev)
	if err != nil {
		return fmt.Errorf("marshal progress event: %w", err)
	}
	return PublishNotify(ctx, w.Pool, ch, string(raw))
}

// AnchorProbeArgs verifies isolated execution on the dedicated anchor queue.
type AnchorProbeArgs struct {
	Channel string `json:"channel"`
	Tag     string `json:"tag"`
}

func (AnchorProbeArgs) Kind() string { return "anchor_probe" }

func (AnchorProbeArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueAnchor,
		MaxAttempts: 2,
	}
}

// AnchorProbeWorker handles AnchorProbeArgs on QueueAnchor.
type AnchorProbeWorker struct {
	river.WorkerDefaults[AnchorProbeArgs]
	Pool *pgxpool.Pool
}

func (w *AnchorProbeWorker) Work(ctx context.Context, job *river.Job[AnchorProbeArgs]) error {
	ch := job.Args.Channel
	if ch == "" {
		ch = NotifyChannelProgress
	}
	raw, err := json.Marshal(ProgressEvent{
		Type:      "anchor",
		ID:        job.Args.Tag,
		Status:    "done",
		Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	})
	if err != nil {
		return err
	}
	return PublishNotify(ctx, w.Pool, ch, string(raw))
}
