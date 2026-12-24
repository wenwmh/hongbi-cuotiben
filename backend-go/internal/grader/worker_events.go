package grader

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// BatchEventPayload matches the locked PG LISTEN/NOTIFY wire contract on hongbi_batch_events (<= 7500B).
type BatchEventPayload struct {
	Type         string // "submission" | "result" | "batch_draft"
	BatchID      string
	SubmissionID string
	ResultID     string
	Status       string
	ProgressText string
	PageCount    int32
}

// MarshalJSON encodes discriminated union payloads strictly matching @hongbi/schema progressEvent:
// - "submission": always includes "progressText" (even "") and includes "pageCount" when > 0
// - "batch_draft": always includes "progressText" (even "")
// - "result": emits ONLY type/batchId/submissionId/resultId/status (never progressText/pageCount)
func (e BatchEventPayload) MarshalJSON() ([]byte, error) {
	switch e.Type {
	case "result":
		return MarshalJSONNoEscape(struct {
			Type         string `json:"type"`
			BatchID      string `json:"batchId"`
			SubmissionID string `json:"submissionId"`
			ResultID     string `json:"resultId"`
			Status       string `json:"status"`
		}{
			Type: e.Type, BatchID: e.BatchID, SubmissionID: e.SubmissionID, ResultID: e.ResultID, Status: e.Status,
		})
	case "batch_draft":
		return MarshalJSONNoEscape(struct {
			Type         string `json:"type"`
			BatchID      string `json:"batchId"`
			Status       string `json:"status"`
			ProgressText string `json:"progressText"`
		}{
			Type: e.Type, BatchID: e.BatchID, Status: e.Status, ProgressText: e.ProgressText,
		})
	default:
		return MarshalJSONNoEscape(struct {
			Type         string `json:"type"`
			BatchID      string `json:"batchId"`
			SubmissionID string `json:"submissionId"`
			Status       string `json:"status"`
			ProgressText string `json:"progressText"`
			PageCount    int32  `json:"pageCount,omitempty"`
		}{
			Type: e.Type, BatchID: e.BatchID, SubmissionID: e.SubmissionID,
			Status: e.Status, ProgressText: e.ProgressText, PageCount: e.PageCount,
		})
	}
}

// PublishBatchEvent emits a lightweight JSON notification (strictly <= 7500B) on hongbi_batch_events.
func PublishBatchEvent(ctx context.Context, exec queue.NotifyExec, ev BatchEventPayload) error {
	if exec == nil {
		return nil
	}
	ev.ProgressText = TruncateRunes(SanitizeDiagnosticText(ev.ProgressText), 400)
	raw, err := MarshalJSONNoEscape(ev)
	if err != nil {
		return err
	}
	if len(raw) > MaxBatchNotifyBytes {
		ev.ProgressText = TruncateRunes(ev.ProgressText, 80)
		raw, err = MarshalJSONNoEscape(ev)
		if err != nil {
			return err
		}
		if len(raw) > MaxBatchNotifyBytes {
			ev.ProgressText = ""
			raw, _ = MarshalJSONNoEscape(ev)
		}
	}
	return queue.PublishNotify(ctx, exec, queue.NotifyChannelBatchEvents, string(raw))
}
