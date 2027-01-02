package classroom

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type mergeClassStudentReq struct {
	TargetStudentID string `json:"targetStudentId"`
}

// MergeClassStudentResponse matches POST /api/classes/{id}/students/{sourceId}/merge.
type MergeClassStudentResponse struct {
	MergedSubmissions int `json:"mergedSubmissions"`
	MergedMistakes    int `json:"mergedMistakes"`
}

type mergeStudentOutcome struct {
	resp          MergeClassStudentResponse
	oldExportKeys []string
	retiredFigs   []string
}

func (s *Service) handleMergeClassStudent(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sourceID, err := validateID(chi.URLParam(r, "sourceId"))
	if err != nil {
		return err
	}
	var req mergeClassStudentReq
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	targetID, err := validateID(req.TargetStudentID)
	if err != nil {
		return err
	}
	if sourceID == targetID {
		return errBadRequest("源学生档案与目标学生档案不能相同")
	}

	ctx := r.Context()
	cls, err := s.q.GetClassByID(ctx, cid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}

	out, err := withTxRetry(ctx, func() (mergeStudentOutcome, error) {
		return s.mergeClassStudentTx(ctx, actor, cls.ID, sourceID, targetID)
	})
	if err != nil {
		return err
	}
	bg := context.Background()
	if s.store != nil {
		for _, k := range uniqueStrings(out.oldExportKeys) {
			_ = s.store.Delete(bg, k)
		}
	}
	s.cleanupRetiredFigureKeys(bg, out.retiredFigs)
	s.bridge.WriteJSON(w, http.StatusOK, out.resp)
	return nil
}

func (s *Service) mergeClassStudentTx(
	ctx context.Context,
	actor Actor,
	classID, sourceID, targetID string,
) (mergeStudentOutcome, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return mergeStudentOutcome{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	// 1. Pre-discover & lock batches in global lock order:
	// batches -> classes -> assignments -> submissions -> assignment_submissions -> users -> memberships -> mistakes
	if err := lockMergeBatchesAndAssignmentsTx(ctx, tx, classID, sourceID, targetID); err != nil {
		return mergeStudentOutcome{}, err
	}
	liveCls, err := qtx.LockClassByID(ctx, classID)
	if err != nil {
		if db.IsNotFound(err) {
			return mergeStudentOutcome{}, errNotFound("记录不存在")
		}
		return mergeStudentOutcome{}, err
	}
	if err := checkOwner(actor, liveCls.OwnerID); err != nil {
		return mergeStudentOutcome{}, err
	}

	sourceSubs, targetBatches, err := lockMergeSubmissionsTx(ctx, tx, sourceID, targetID)
	if err != nil {
		return mergeStudentOutcome{}, err
	}
	sourceAsgnSubs, targetAsgns, err := lockMergeAssignmentSubmissionsTx(ctx, tx, sourceID, targetID)
	if err != nil {
		return mergeStudentOutcome{}, err
	}

	sourceUser, targetUser, err := lockAndValidateMergeStudentsTx(ctx, tx, qtx, liveCls.ID, sourceID, targetID)
	if err != nil {
		return mergeStudentOutcome{}, err
	}

	sourceMistakes, targetMistakes, err := lockMergeStudentMistakesTx(ctx, tx, qtx, sourceID, targetID)
	if err != nil {
		return mergeStudentOutcome{}, err
	}

	for _, sub := range sourceSubs {
		if targetBatches[sub.batchID] {
			return mergeStudentOutcome{}, errConflict("两名学生在同一批次均已有答卷，请先核对同批重复答卷后再合并")
		}
	}
	for _, as := range sourceAsgnSubs {
		if targetAsgns[as.assignmentID] {
			return mergeStudentOutcome{}, errConflict("两名学生在同一在线作业均已有提交，请先核对后再合并")
		}
	}

	stamp := s.now()
	var oldExports []string
	for _, sub := range sourceSubs {
		nextLabel := sub.label
		if sourceUser.DisplayName != "" && sub.label == sourceUser.DisplayName && targetUser.DisplayName != "" {
			nextLabel = targetUser.DisplayName
		}
		if _, err := tx.Exec(ctx, `
			UPDATE submissions
			SET student_id = $2, label = $3, export_key = NULL, export_detailed_key = NULL, updated_at = $4
			WHERE id = $1`, sub.id, targetID, nextLabel, stamp,
		); err != nil {
			return mergeStudentOutcome{}, err
		}
		if sub.exportKey != "" {
			oldExports = append(oldExports, sub.exportKey)
		}
		if sub.exportDetailedKey != "" {
			oldExports = append(oldExports, sub.exportDetailedKey)
		}
	}
	for _, as := range sourceAsgnSubs {
		if _, err := tx.Exec(ctx, `UPDATE assignment_submissions SET student_id = $2, updated_at = $3 WHERE id = $1`, as.id, targetID, stamp); err != nil {
			return mergeStudentOutcome{}, err
		}
	}

	var retiredFigs []string
	mergedMistakes, err := mergeStudentMistakesRecordsTx(ctx, tx, qtx, targetID, sourceMistakes, targetMistakes, stamp, &retiredFigs)
	if err != nil {
		return mergeStudentOutcome{}, err
	}

	if _, err := qtx.DeleteMembershipsByClassAndStudent(ctx, sqlcgen.DeleteMembershipsByClassAndStudentParams{
		ClassID: liveCls.ID, StudentID: sourceID,
	}); err != nil {
		return mergeStudentOutcome{}, err
	}
	_, _ = tx.Exec(ctx, `
		DELETE FROM users u
		WHERE u.id = $1
		  AND u.username LIKE 'roster_%'
		  AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.student_id = u.id)
		  AND NOT EXISTS (SELECT 1 FROM submissions s WHERE s.student_id = u.id)
		  AND NOT EXISTS (SELECT 1 FROM assignment_submissions asub WHERE asub.student_id = u.id)
		  AND NOT EXISTS (SELECT 1 FROM mistakes mk WHERE mk.owner_id = u.id)`, sourceID)

	if err := tx.Commit(ctx); err != nil {
		return mergeStudentOutcome{}, err
	}
	return mergeStudentOutcome{
		resp: MergeClassStudentResponse{
			MergedSubmissions: len(sourceSubs),
			MergedMistakes:    mergedMistakes,
		},
		oldExportKeys: oldExports,
		retiredFigs:   retiredFigs,
	}, nil
}
