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
// Accepts questionIds, question_ids, single questionId/question_id, and paperId/paper_id.
type IndexVectorsArgs struct {
	QuestionIDs []string `json:"questionIds,omitempty"`
	PaperID     string   `json:"paperId,omitempty"`
	OwnerID     string   `json:"ownerId,omitempty"`
	Force       bool     `json:"force,omitempty"`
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
		QuestionIDsAlt []string `json:"question_ids"`
		QuestionID     string   `json:"questionId"`
		QuestionIDAlt  string   `json:"question_id"`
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
	seen := make(map[string]struct{})
	add := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		a.QuestionIDs = append(a.QuestionIDs, id)
	}
	for _, id := range raw.QuestionIDs {
		add(id)
	}
	for _, id := range raw.QuestionIDsAlt {
		add(id)
	}
	add(raw.QuestionID)
	add(raw.QuestionIDAlt)
	a.PaperID = raw.PaperID
	if a.PaperID == "" {
		a.PaperID = raw.PaperIDAlt
	}
	a.OwnerID = raw.OwnerID
	if a.OwnerID == "" {
		a.OwnerID = raw.OwnerIDAlt
	}
	a.Force = raw.Force || raw.All
	return nil
}

// GradeSubmissionArgs enqueues submission grading on QueueDefault.
type GradeSubmissionArgs struct {
	SubmissionID string `json:"submissionId"`
	BatchID      string `json:"batchId"`
	RunID        string `json:"runId,omitempty"`
}

func (GradeSubmissionArgs) Kind() string { return "grade_submission" }

func (GradeSubmissionArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueDefault,
		MaxAttempts: 3,
	}
}

// SolveAnchorArgs enqueues Solve-Before-Grade anchor generation on QueueAnchor (isolated from QueueDefault).
type SolveAnchorArgs struct {
	BatchID string `json:"batchId"`
	Token   string `json:"token,omitempty"`
}

func (SolveAnchorArgs) Kind() string { return "solve_anchor" }

func (SolveAnchorArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueAnchor,
		MaxAttempts: 2,
	}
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
