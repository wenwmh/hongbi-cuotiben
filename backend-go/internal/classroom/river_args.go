package classroom

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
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

type returnAssignmentRequest struct {
	StudentIDs  optStringSlice `json:"studentIds"`
	TeacherNote optString      `json:"teacherNote"`
}

type studentEmbedDecision struct {
	autoLocal    bool
	embeddingOff bool
}

// precomputeStudentAutoLocalEmbed mirrors extract.ResolveModelConfig(..., "embedding", true)
// and honours embeddingMode == "off" without N+1 queries inside the return transaction.
func (s *Service) precomputeStudentAutoLocalEmbed(ctx context.Context, studentIDs []string) (map[string]studentEmbedDecision, studentEmbedDecision, error) {
	provs, err := s.q.ListActiveProvidersWithOwner(ctx)
	if err != nil {
		return nil, studentEmbedDecision{}, err
	}
	var users []sqlcgen.ListUsersByIDsRow
	if len(studentIDs) > 0 {
		users, err = s.q.ListUsersByIDs(ctx, studentIDs)
		if err != nil {
			return nil, studentEmbedDecision{}, err
		}
	}

	var activeShared []sqlcgen.ListActiveProvidersWithOwnerRow
	for _, pr := range provs {
		if pr.Shared && !pr.OwnerDisabled {
			activeShared = append(activeShared, pr)
		}
	}
	sort.Slice(activeShared, func(i, j int) bool {
		aHas := strings.TrimSpace(deref(activeShared[i].EmbeddingModel)) != ""
		bHas := strings.TrimSpace(deref(activeShared[j].EmbeddingModel)) != ""
		if aHas != bHas {
			return aHas
		}
		aAdmin := activeShared[i].OwnerRole == "admin"
		bAdmin := activeShared[j].OwnerRole == "admin"
		if aAdmin != bAdmin {
			return aAdmin
		}
		if !activeShared[i].CreatedAt.Equal(activeShared[j].CreatedAt) {
			return activeShared[i].CreatedAt.Before(activeShared[j].CreatedAt)
		}
		return activeShared[i].ID < activeShared[j].ID
	})
	hasSharedEmbed := len(activeShared) > 0 && strings.TrimSpace(deref(activeShared[0].EmbeddingModel)) != ""

	eval := func(uid string, prefsRaw []byte) studentEmbedDecision {
		var p struct {
			EmbeddingMode       string `json:"embeddingMode"`
			EmbeddingProviderID string `json:"embeddingProviderId"`
			ProviderID          string `json:"providerId"`
		}
		_ = json.Unmarshal(prefsRaw, &p)
		switch firstNonEmpty(strings.TrimSpace(p.EmbeddingMode), "auto") {
		case "off":
			return studentEmbedDecision{autoLocal: false, embeddingOff: true}
		case "provider":
			return studentEmbedDecision{autoLocal: false, embeddingOff: false}
		case "local":
			return studentEmbedDecision{autoLocal: true, embeddingOff: false}
		}

		// Match ResolveModelConfig("embedding"): check embeddingProviderId -> providerId,
		// skipping any preferred chat-only provider whose embedding_model is empty!
		seen := make(map[string]bool, 2)
		for _, candID := range []string{strings.TrimSpace(p.EmbeddingProviderID), strings.TrimSpace(p.ProviderID)} {
			if candID == "" || seen[candID] {
				continue
			}
			seen[candID] = true
			for _, pr := range provs {
				if pr.ID != candID || pr.OwnerDisabled {
					continue
				}
				if (uid != "" && pr.OwnerID == uid) || pr.Shared {
					if strings.TrimSpace(deref(pr.EmbeddingModel)) != "" {
						return studentEmbedDecision{autoLocal: false, embeddingOff: false}
					}
					break
				}
			}
		}
		return studentEmbedDecision{autoLocal: !hasSharedEmbed, embeddingOff: false}
	}

	out := make(map[string]studentEmbedDecision, len(users))
	for _, u := range users {
		out[u.ID] = eval(u.ID, u.Prefs)
	}
	return out, eval("", nil), nil
}

func (s *Service) handleReturnAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.readOwnedAssignment(r.Context(), actor, aid)
	if err != nil {
		return err
	}
	var body returnAssignmentRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, defaultJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.StudentIDs.Set {
		if len(body.StudentIDs.Value) < 1 || len(body.StudentIDs.Value) > 200 {
			return errBadRequest("数据校验失败")
		}
		for _, sid := range body.StudentIDs.Value {
			if !validIDRe.MatchString(sid) {
				return errBadRequest("数据校验失败")
			}
		}
	}
	if body.TeacherNote.Set && !validateSafeText(body.TeacherNote.Value, 0, 2000) {
		return errBadRequest("数据校验失败")
	}

	preAs, err := s.q.ListAssignmentSubmissionsByAssignment(r.Context(), asgn.ID)
	if err != nil {
		return err
	}
	var preStuIDs []string
	if body.StudentIDs.Set {
		preStuIDs = uniqueStrings(body.StudentIDs.Value)
	} else {
		for _, as := range preAs {
			if as.State != "returned" {
				preStuIDs = append(preStuIDs, as.StudentID)
			}
		}
		preStuIDs = uniqueStrings(preStuIDs)
	}
	embedByStu, defEmbed, err := s.precomputeStudentAutoLocalEmbed(r.Context(), preStuIDs)
	if err != nil {
		return err
	}

	out, err := withTxRetry(r.Context(), func() (returnTxOutcome, error) {
		return s.returnAssignmentInTx(r.Context(), actor, asgn, body, embedByStu, defEmbed)
	})
	if err != nil {
		return err
	}
	s.notifyInvalidateUndo(out.returnedResultIDs)
	s.cleanupRetiredFigureKeys(context.Background(), out.retiredFig)
	if s.store != nil {
		for _, k := range uniqueStrings(out.retiredCorr) {
			_ = s.store.Delete(context.Background(), k)
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, ReturnAssignmentResult{ReturnedIDs: out.returnedIDs, Skipped: out.skipped})
	return nil
}
