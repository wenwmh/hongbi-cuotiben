package grading

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

// Callers hold the batch lock throughout membership checks and writes.
func changeBatchClass(ctx context.Context, tx pgx.Tx, batch sqlcgen.Batch, classID *string) error {
	if classID != nil {
		cls, err := sqlcgen.New(tx).LockClassByID(ctx, *classID)
		if db.IsNotFound(err) {
			return errNotFound("班级不存在")
		}
		if err != nil {
			return err
		}
		if cls.OwnerID != batch.OwnerID {
			return errForbidden("请选择批次所属教师的班级")
		}
	}
	if err := requireOffline(ctx, tx, batch.ID); err != nil {
		return err
	}
	var conflict bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT FROM submissions s WHERE s.batch_id=$1 AND s.student_id IS NOT NULL
		AND NOT EXISTS (SELECT FROM memberships m WHERE m.student_id=s.student_id AND m.class_id=$2 FOR SHARE)
	)`, batch.ID, classID).Scan(&conflict)
	if err != nil {
		return err
	}
	if conflict {
		return errConflict("批次中已有答卷绑定了目标班级以外的学生，请先解绑这些答卷")
	}
	_, err = tx.Exec(ctx, `UPDATE batches SET class_id=$2 WHERE id=$1`, batch.ID, classID)
	return err
}

func isBatchOnlineTx(ctx context.Context, tx pgx.Tx, batchID string) (bool, error) {
	var online bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM assignments WHERE batch_id = $1)`, batchID).Scan(&online)
	return online, err
}

func isSubmissionReturnedTx(ctx context.Context, q *sqlcgen.Queries, subID string) (bool, error) {
	asub, err := q.GetAssignmentSubmissionBySubmissionID(ctx, &subID)
	if err != nil {
		if db.IsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	return asub.State == "returned", nil
}

func (s *Service) checkRunAllowed(ctx context.Context, batch sqlcgen.Batch, subID string) error {
	asgns, err := s.q.ListAssignmentsByBatchID(ctx, batch.ID)
	if err != nil {
		return err
	}
	if len(asgns) == 0 {
		if batch.Published {
			return errConflict("当前批次已发布成绩，请先撤回发布后再重跑答卷")
		}
		return nil
	}
	returned, err := isSubmissionReturnedTx(ctx, s.q, subID)
	if err != nil {
		return err
	}
	if returned {
		return errConflict("该答卷已发还给学生，无法重新送批")
	}
	return nil
}

func requireOffline(ctx context.Context, tx pgx.Tx, batchID string) error {
	online, err := isBatchOnlineTx(ctx, tx, batchID)
	if err != nil {
		return err
	}
	if online {
		return errConflict("在线作业的班级和学生由作业名册管理")
	}
	return nil
}

func validateClaimStudent(ctx context.Context, tx pgx.Tx, batch sqlcgen.Batch, studentID, excludeSubmissionID string) error {
	if batch.ClassID == nil {
		return errConflict("请先在批次设置中关联班级")
	}
	var member string
	err := tx.QueryRow(ctx, `SELECT m.student_id FROM memberships m
		JOIN classes c ON c.id=m.class_id
		JOIN users u ON u.id=m.student_id AND u.role='student'
		WHERE m.class_id=$1 AND m.student_id=$2 AND c.owner_id=$3 FOR SHARE OF m`,
		batch.ClassID, studentID, batch.OwnerID).Scan(&member)
	if db.IsNotFound(err) {
		return errConflict("该学生不属于批次所属班级，请刷新名册后重新选择")
	}
	if err != nil {
		return err
	}
	var dup bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM submissions s
		WHERE s.batch_id = $1 AND s.student_id = $2 AND s.id <> $3
		  AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = $1)
	)`, batch.ID, studentID, excludeSubmissionID).Scan(&dup)
	if err != nil {
		return err
	}
	if dup {
		return errConflict("该学生在本批次已关联另一份答卷，请先核对或解绑")
	}
	return nil
}

type submissionPatchReq struct {
	StudentID         json.RawMessage      `json:"studentId"`
	CreateStudentName *string              `json:"createStudentName"`
	Label             strictOptionalString `json:"label"`
	DismissAnomalies  *bool                `json:"dismissAnomalies"`
}

func (s *Service) handlePatchSubmission(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req submissionPatchReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	setStudent, studentID, err := parseOptionalNullableID(req.StudentID)
	if err != nil {
		return err
	}
	hasCreateName := req.CreateStudentName != nil
	var createName, preHashedPw string
	if hasCreateName {
		if setStudent {
			return errBadRequest("不可同时指定 studentId 与 createStudentName")
		}
		createName = strings.TrimSpace(*req.CreateStudentName)
		if !identity.ValidDisplayName(createName) {
			return errBadRequest("学生姓名不能为空或包含非法字符（最多 64 位）")
		}
		preHashedPw, err = generateUnusablePasswordHash()
		if err != nil {
			return err
		}
	}
	dismissAnomalies := req.DismissAnomalies != nil && *req.DismissAnomalies
	if !setStudent && !hasCreateName && !req.Label.Set && !dismissAnomalies {
		return errBadRequest("请指定学生、答卷名称或异常消警指令")
	}
	ctx := r.Context()
	sub, _, err := s.readSub(ctx, actor, sid)
	if err != nil {
		return err
	}

	var retiredFigs, retiredCorrs []string
	saved, err := withTransientRetry(ctx, func() (sqlcgen.Submission, error) {
		retiredFigs, retiredCorrs = nil, nil
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		defer tx.Rollback(ctx)
		q := s.q.WithTx(tx)
		batch, err := q.LockBatchByID(ctx, sub.BatchID)
		if err != nil {
			return sqlcgen.Submission{}, err
		}
		if err := checkOwner(actor, batch.OwnerID); err != nil {
			return sqlcgen.Submission{}, err
		}
		if hasCreateName {
			if err := requireOffline(ctx, tx, batch.ID); err != nil {
				return sqlcgen.Submission{}, err
			}
			if batch.ClassID == nil {
				return sqlcgen.Submission{}, errConflict("请先在批次设置中关联班级")
			}
			cls, cErr := q.LockClassByID(ctx, *batch.ClassID)
			if cErr != nil {
				if db.IsNotFound(cErr) {
					return sqlcgen.Submission{}, errConflict("关联班级不存在")
				}
				return sqlcgen.Submission{}, cErr
			}
			if cls.OwnerID != batch.OwnerID {
				return sqlcgen.Submission{}, errForbidden("没有权限")
			}
		}
		live, err := q.LockSubmissionByID(ctx, sid)
		if err != nil {
			return live, err
		}
		if live.BatchID != batch.ID {
			return live, errConflict("答卷所属批次已变化，请刷新")
		}
		var lockedQRs []sqlcgen.QuestionResult
		var qrsLocked bool
		next := createSubmissionMeta{StudentID: live.StudentID, Label: live.Label}
		effSetStudent := setStudent
		if hasCreateName {
			if batch.Published {
				if err := validatePublishedClaimSubmissionSettledTx(ctx, tx, q, live); err != nil {
					return live, err
				}
			}
			if derefStr(live.StudentID) != "" || (batch.Published && live.Status == "done") {
				lockedQRs, err = q.LockQuestionResultsBySubmissionID(ctx, sid)
				if err != nil {
					return live, err
				}
				qrsLocked = true
			}
			resolvedID, rErr := resolveOrCreateClassRosterStudentTx(ctx, tx, batch, sid, createName, preHashedPw, s.now())
			if rErr != nil {
				return live, rErr
			}
			next.StudentID = &resolvedID
			effSetStudent = true
			if !req.Label.Set && isMachineSubmissionLabel(live.Label) {
				next.Label = createName
			}
		} else if setStudent {
			if err := requireOffline(ctx, tx, batch.ID); err != nil {
				return live, err
			}
			if studentID != nil {
				if err := validateClaimStudent(ctx, tx, batch, *studentID, sid); err != nil {
					return live, err
				}
				if batch.Published {
					if err := validatePublishedClaimSubmissionSettledTx(ctx, tx, q, live); err != nil {
						return live, err
					}
				}
			}
			next.StudentID = studentID
		}
		if req.Label.Set {
			next.Label = req.Label.Value
		}
		if err := validateCreateSubMeta(&next); err != nil {
			return live, err
		}
		oldStudentID := derefStr(live.StudentID)
		newStudentID := derefStr(next.StudentID)
		studentChanged := effSetStudent && oldStudentID != newStudentID
		if next.Label == live.Label && !studentChanged && !dismissAnomalies {
			return live, nil
		}

		var slotByID, slotByNo map[string]*sourceQuestionInfo
		needStudentSync := (studentChanged && (oldStudentID != "" || (batch.Published && live.Status == "done"))) ||
			(dismissAnomalies && newStudentID != "" && batch.Published && live.Status == "done")
		if needStudentSync {
			slotByID, slotByNo = loadPaperSlotMapTx(ctx, q, batch.PaperID)
			if !qrsLocked {
				lockedQRs, err = q.LockQuestionResultsBySubmissionID(ctx, sid)
				if err != nil {
					return live, err
				}
			}
			if err := prelockClaimStudentMistakesTx(ctx, q, batch.OwnerID, oldStudentID, newStudentID, lockedQRs); err != nil {
				return live, err
			}
		}

		stamp := nextUpdatedAt(s.now(), live.UpdatedAt)
		if dismissAnomalies {
			hasFormal := false
			if batch.PaperID != nil {
				if p, pErr := q.GetPaperByID(ctx, *batch.PaperID); pErr == nil && !isAutoDraftPaper(&p) {
					hasFormal = true
				}
			}
			nextWarn := live.AnswerSheetWarning
			if hasFormal {
				nextWarn = nil
			}
			var curAnom []byte
			_ = tx.QueryRow(ctx, `SELECT grading_anomalies FROM submissions WHERE id=$1`, sid).Scan(&curAnom)
			archiveEntry := mustJSON(map[string]any{
				"dismissedAt": formatTime(stamp),
				"dismissedBy": actor.ID,
				"anomalies":   json.RawMessage(rawJSONOrEmptyArray(curAnom)),
			})
			_, err = tx.Exec(ctx, `
				UPDATE submissions
				SET student_id = $2,
				    label = $3,
				    dismissed_grading_anomalies = CASE
				      WHEN grading_anomalies IS NOT NULL AND jsonb_typeof(grading_anomalies) = 'array' AND jsonb_array_length(grading_anomalies) > 0
				      THEN COALESCE(dismissed_grading_anomalies, '[]'::jsonb) || jsonb_build_array($6::jsonb)
				      ELSE dismissed_grading_anomalies
				    END,
				    grading_anomalies = NULL,
				    answer_sheet_warning = $4,
				    updated_at = $5,
				    export_key = NULL,
				    export_detailed_key = NULL
				WHERE id = $1`, sid, next.StudentID, next.Label, nextWarn, stamp, string(archiveEntry))
			if err != nil {
				return live, err
			}
			if _, _, _, err = recomputeSubmissionTx(ctx, q, live, stamp); err != nil {
				return live, err
			}
		} else {
			_, err = tx.Exec(ctx, `UPDATE submissions SET student_id=$2,label=$3,updated_at=$4,
				export_key=NULL,export_detailed_key=NULL WHERE id=$1`, sid, next.StudentID, next.Label, stamp)
			if err != nil {
				return live, err
			}
		}
		updated, err := q.GetSubmissionByID(ctx, sid)
		if err != nil {
			return live, err
		}
		if needStudentSync {
			if studentChanged {
				if err := s.syncOfflineClaimStudentChangeTx(
					ctx, tx, q, batch, updated, lockedQRs, slotByID, slotByNo,
					oldStudentID, newStudentID, stamp, &retiredFigs, &retiredCorrs,
				); err != nil {
					return live, err
				}
			} else {
				if err := s.syncOfflineSubmissionStudentMistakesTx(
					ctx, tx, q, batch, updated, lockedQRs, slotByID, slotByNo,
					newStudentID, stamp, &retiredFigs, &retiredCorrs,
				); err != nil {
					return live, err
				}
			}
		}
		if err := publishSubmissionEventTx(ctx, tx, updated); err != nil {
			return live, err
		}
		if err := tx.Commit(ctx); err != nil {
			return live, err
		}
		s.deleteStorageKeys(context.Background(), live.ExportKey, live.ExportDetailedKey)
		return updated, nil
	})
	if db.IsNotFound(err) {
		return errNotFound("答卷或批次不存在")
	}
	if err != nil {
		return err
	}
	s.cleanupRetiredAssets(context.Background(), retiredFigs, retiredCorrs, nil, nil)
	s.bridge.WriteJSON(w, http.StatusOK, toSubmissionView(saved))
	return nil
}
