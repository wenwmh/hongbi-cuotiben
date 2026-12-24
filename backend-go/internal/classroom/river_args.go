package classroom

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

const (
	queueDefault             = river.QueueDefault
	notifyChannelBatchEvents = "hongbi_batch_events"
	localEmbeddingSpace      = "local:hash-v1-1536"
)

// GradeSubmissionJobArgs matches Blueprint 2.1.A River wire contract ("grade_submission").
type GradeSubmissionJobArgs struct {
	SubmissionID string `json:"submissionId"`
	BatchID      string `json:"batchId"`
	RunID        string `json:"runId,omitempty"`
}

func (GradeSubmissionJobArgs) Kind() string { return "grade_submission" }

func (GradeSubmissionJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       queueDefault,
		MaxAttempts: 3,
	}
}

// IndexVectorsJobArgs matches Blueprint 2.1.A River wire contract ("index_vectors").
type IndexVectorsJobArgs struct {
	QuestionIDs []string `json:"questionIds,omitempty"`
	MistakeIDs  []string `json:"mistakeIds,omitempty"`
	PaperID     string   `json:"paperId,omitempty"`
	OwnerID     string   `json:"ownerId,omitempty"`
	Force       bool     `json:"force,omitempty"`
}

func (IndexVectorsJobArgs) Kind() string { return "index_vectors" }

func (IndexVectorsJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       queueDefault,
		MaxAttempts: 3,
	}
}

func (s *Service) enqueueGradeSubmissionTx(ctx context.Context, tx pgx.Tx, subID, batchID, runID string) error {
	if s.riverClient == nil {
		return nil
	}
	if _, err := s.riverClient.InsertTx(ctx, tx, GradeSubmissionJobArgs{
		SubmissionID: subID,
		BatchID:      batchID,
		RunID:        runID,
	}, nil); err != nil {
		return fmt.Errorf("enqueue grade_submission: %w", err)
	}
	return nil
}

func (s *Service) enqueueIndexMistakeVectorsTx(ctx context.Context, tx pgx.Tx, mistakeIDs []string, ownerID string) error {
	if s.riverClient == nil || len(mistakeIDs) == 0 {
		return nil
	}
	if _, err := s.riverClient.InsertTx(ctx, tx, IndexVectorsJobArgs{
		MistakeIDs: uniqueStrings(mistakeIDs),
		OwnerID:    ownerID,
		Force:      false,
	}, nil); err != nil {
		return fmt.Errorf("enqueue index_vectors: %w", err)
	}
	return nil
}

type batchSubmissionEvent struct {
	Type         string `json:"type"`
	BatchID      string `json:"batchId"`
	SubmissionID string `json:"submissionId"`
	Status       string `json:"status"`
	ProgressText string `json:"progressText"`
	PageCount    int32  `json:"pageCount,omitempty"`
}

func publishSubmissionEventTx(ctx context.Context, tx pgx.Tx, sub sqlcgen.ListSubmissionsByBatchRow) error {
	raw, err := json.Marshal(batchSubmissionEvent{
		Type:         "submission",
		BatchID:      sub.BatchID,
		SubmissionID: sub.ID,
		Status:       sub.Status,
		ProgressText: sub.ProgressText,
		PageCount:    sub.PageCount,
	})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "SELECT pg_notify($1, $2)", notifyChannelBatchEvents, string(raw))
	return err
}
