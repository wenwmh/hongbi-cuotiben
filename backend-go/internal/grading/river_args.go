package grading

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

const (
	// QueueAnchor is the isolated River queue for solve_anchor jobs (blueprint 2.1 A).
	QueueAnchor = "anchor"

	// NotifyChannelBatchEvents is the PG LISTEN/NOTIFY channel for batch SSE events.
	NotifyChannelBatchEvents = "hongbi_batch_events"

	// NotifyChannelPaperEvents is the PG LISTEN/NOTIFY channel for paper SSE events.
	NotifyChannelPaperEvents = "hongbi_paper_events"

	maxNotifyPayloadBytes = 7500
)

// GradeSubmissionArgs matches the pre-locked River wire contract (blueprint 2.1 A).
type GradeSubmissionArgs struct {
	SubmissionID string `json:"submissionId"`
	BatchID      string `json:"batchId"`
	RunID        string `json:"runId,omitempty"`
}

func (GradeSubmissionArgs) Kind() string { return "grade_submission" }

func (GradeSubmissionArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

// SolveAnchorArgs matches the pre-locked River wire contract (blueprint 2.1 A).
type SolveAnchorArgs struct {
	BatchID      string `json:"batchId"`
	SubmissionID string `json:"submissionId"`
	Token        string `json:"token,omitempty"`
}

func (SolveAnchorArgs) Kind() string { return "solve_anchor" }

func (SolveAnchorArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueAnchor,
		MaxAttempts: 2,
	}
}

// RegradeQuestionArgs matches the pre-locked River wire contract (blueprint 2.1 A).
type RegradeQuestionArgs struct {
	ResultID         string          `json:"resultId"`
	BatchID          string          `json:"batchId"`
	SubmissionID     string          `json:"submissionId"`
	RequestID        string          `json:"requestId,omitempty"`
	Instructions     string          `json:"instructions,omitempty"`
	PromptTemplateID *NullableString `json:"promptTemplateId,omitempty"`
}

func (RegradeQuestionArgs) Kind() string { return "regrade_question" }

func (RegradeQuestionArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 2,
	}
}

// IndexVectorsArgs matches the pre-locked River wire contract (blueprint 2.1 A).
type IndexVectorsArgs struct {
	QuestionIDs []string `json:"questionIds,omitempty"`
	MistakeIDs  []string `json:"mistakeIds,omitempty"`
	PaperID     string   `json:"paperId,omitempty"`
	OwnerID     string   `json:"ownerId"`
	Force       bool     `json:"force,omitempty"`
}

func (IndexVectorsArgs) Kind() string { return "index_vectors" }

func (IndexVectorsArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

// ExtractPaperArgs matches the M2-A/M2-C River wire contract for promote-paper extractWithAi=true.
type ExtractPaperArgs struct {
	PaperID string `json:"paperId"`
	OwnerID string `json:"ownerId"`
	RunID   string `json:"runId,omitempty"`
}

func (ExtractPaperArgs) Kind() string { return "extract_paper" }

func (ExtractPaperArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

func (s *Service) enqueueGradeSubmissionTx(ctx context.Context, tx pgx.Tx, sub sqlcgen.Submission) error {
	if _, err := s.riverClient.InsertTx(ctx, tx, GradeSubmissionArgs{
		SubmissionID: sub.ID,
		BatchID:      sub.BatchID,
		RunID:        derefStr(sub.GradingRunID),
	}, nil); err != nil {
		return fmt.Errorf("enqueue grade_submission: %w", err)
	}
	return nil
}

func (s *Service) enqueueSolveAnchorTx(ctx context.Context, tx pgx.Tx, batchID, submissionID, token string) error {
	if _, err := s.riverClient.InsertTx(ctx, tx, SolveAnchorArgs{
		BatchID:      batchID,
		SubmissionID: submissionID,
		Token:        token,
	}, nil); err != nil {
		return fmt.Errorf("enqueue solve_anchor: %w", err)
	}
	return nil
}

func (s *Service) enqueueRegradeQuestionTx(
	ctx context.Context,
	tx pgx.Tx,
	args RegradeQuestionArgs,
) error {
	if _, err := s.riverClient.InsertTx(ctx, tx, args, nil); err != nil {
		return fmt.Errorf("enqueue regrade_question: %w", err)
	}
	return nil
}

func (s *Service) enqueueExtractPaperTx(ctx context.Context, tx pgx.Tx, paperID, ownerID, runID string) error {
	if _, err := s.riverClient.InsertTx(ctx, tx, ExtractPaperArgs{
		PaperID: paperID,
		OwnerID: ownerID,
		RunID:   runID,
	}, nil); err != nil {
		return fmt.Errorf("enqueue extract_paper: %w", err)
	}
	return nil
}

func publishBatchEventTx(ctx context.Context, tx pgx.Tx, ev BatchEvent) error {
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	if len(raw) > maxNotifyPayloadBytes && ev.ProgressText != nil {
		trunc := safeTruncateCodePoints(*ev.ProgressText, 200)
		ev.ProgressText = &trunc
		raw, err = json.Marshal(ev)
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, "SELECT pg_notify($1, $2)", NotifyChannelBatchEvents, string(raw))
	return err
}

func publishSubmissionEventTx(ctx context.Context, tx pgx.Tx, sub sqlcgen.Submission) error {
	pc := int(sub.PageCount)
	pt := sub.ProgressText
	return publishBatchEventTx(ctx, tx, BatchEvent{
		Type:         "submission",
		BatchID:      sub.BatchID,
		SubmissionID: sub.ID,
		Status:       sub.Status,
		ProgressText: &pt,
		PageCount:    &pc,
	})
}

func publishResultEventTx(ctx context.Context, tx pgx.Tx, batchID string, row sqlcgen.QuestionResult) error {
	return publishBatchEventTx(ctx, tx, BatchEvent{
		Type:         "result",
		BatchID:      batchID,
		SubmissionID: row.SubmissionID,
		ResultID:     row.ID,
		Status:       row.Status,
	})
}

func publishBatchDraftEventTx(ctx context.Context, tx pgx.Tx, batchID, status, progressText string) error {
	pt := progressText
	return publishBatchEventTx(ctx, tx, BatchEvent{
		Type:         "batch_draft",
		BatchID:      batchID,
		Status:       status,
		ProgressText: &pt,
	})
}

func publishPaperEventTx(ctx context.Context, tx pgx.Tx, p sqlcgen.Paper) error {
	pc := int(p.PageCount)
	payload := map[string]any{
		"type":         "paper",
		"paperId":      p.ID,
		"status":       p.Status,
		"progressText": p.ProgressText,
		"pageCount":    pc,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "SELECT pg_notify($1, $2)", NotifyChannelPaperEvents, string(raw))
	return err
}
