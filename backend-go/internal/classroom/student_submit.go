package classroom

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type studentSubmitPayload struct {
	Files []uploadFileJSON `json:"files"`
	Note  *string          `json:"note"`
}

func (s *Service) requireStudentEnrollment(ctx context.Context, studentID, assignmentID string) (sqlcgen.Assignment, error) {
	asgn, err := s.q.GetAssignmentByID(ctx, assignmentID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Assignment{}, errNotFound("记录不存在")
		}
		return sqlcgen.Assignment{}, err
	}
	if _, err := s.q.GetMembershipByClassAndStudent(ctx, sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: asgn.ClassID, StudentID: studentID,
	}); err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Assignment{}, errForbidden("没有权限")
		}
		return sqlcgen.Assignment{}, err
	}
	return asgn, nil
}

func checkStudentCanSubmitState(asgn sqlcgen.Assignment, existing *sqlcgen.AssignmentSubmission) error {
	if asgn.Status != "open" {
		return errConflict("该作业已截止关闭，无法提交")
	}
	if existing == nil {
		return nil
	}
	switch existing.State {
	case "grading":
		return errConflict("老师正在批改你的答卷，暂不可改交")
	case "graded":
		return errConflict("你的答卷已完成批改等待发还，暂不可改交")
	case "returned":
		return errConflict("该作业已发还，无法再修改提交")
	}
	if !asgn.AllowResubmit {
		return errConflict("该作业不允许重复提交")
	}
	return nil
}

// handleStudentSubmitAssignment streams up to 50 MiB/PDF (64 MiB total, <=20 files),
// enforces global lock order assignments(6) -> assignment_submissions(8), increments revision,
// and cleans up old uploaded files no longer referenced by submissions.source_files.
func (s *Service) handleStudentSubmitAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.requireStudentEnrollment(r.Context(), actor.ID, aid)
	if err != nil {
		return err
	}

	var preAs *sqlcgen.AssignmentSubmission
	if ex, gErr := s.q.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: actor.ID,
	}); gErr == nil {
		preAs = &ex
	} else if !db.IsNotFound(gErr) {
		return gErr
	}
	if err := checkStudentCanSubmitState(asgn, preAs); err != nil {
		return err
	}
	if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
		return err
	}

	nextRevHint := int32(1)
	if preAs != nil {
		nextRevHint = preAs.Revision + 1
	}
	uploadDir := "assignments/" + asgn.ID + "/students/" + actor.ID + "/rev-" + itoa32(nextRevHint)

	var note string
	var uploaded []SourceAsset
	if isMultipartRequest(r) {
		upRes, mErr := streamClassroomMultipart(w, r, s.store, multipartUploadOpts{
			StoragePrefix: uploadDir, FileField: "files", MinFiles: 1, MaxFiles: maxClassroomFiles,
		})
		if mErr != nil {
			return mErr
		}
		uploaded = upRes.Files
		if rawMeta, hasMeta := upRes.Fields["metadata"]; hasMeta {
			var meta struct {
				Note *string `json:"note"`
			}
			dec := json.NewDecoder(strings.NewReader(rawMeta))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&meta); err != nil {
				deleteAssetsBestEffort(s.store, uploaded)
				return errBadRequest("数据校验失败")
			}
			if meta.Note != nil {
				note = *meta.Note
			}
		} else if rawNote, hasNote := upRes.Fields["note"]; hasNote {
			note = rawNote
		}
		if !validateSafeText(note, 0, 1000) {
			deleteAssetsBestEffort(s.store, uploaded)
			return errBadRequest("数据校验失败")
		}
	} else {
		var p studentSubmitPayload
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &p); err != nil {
			return err
		}
		if p.Note != nil {
			if !validateSafeText(*p.Note, 0, 1000) {
				return errBadRequest("数据校验失败")
			}
			note = *p.Note
		}
		uploaded, err = persistBase64Uploads(r.Context(), s.store, uploadDir, p.Files, 1, maxClassroomFiles)
		if err != nil {
			return err
		}
	}

	cleanupNew := func() { deleteAssetsBestEffort(s.store, uploaded) }

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		cleanupNew()
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	liveAsgn, err := qtx.LockAssignmentByID(r.Context(), asgn.ID)
	if err != nil {
		cleanupNew()
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if _, err := qtx.GetMembershipByClassAndStudent(r.Context(), sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: liveAsgn.ClassID, StudentID: actor.ID,
	}); err != nil {
		cleanupNew()
		if db.IsNotFound(err) {
			return errForbidden("没有权限")
		}
		return err
	}

	var liveAs *sqlcgen.AssignmentSubmission
	if found, gErr := qtx.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: liveAsgn.ID, StudentID: actor.ID,
	}); gErr == nil {
		locked, lErr := qtx.LockAssignmentSubmissionByID(r.Context(), found.ID)
		if lErr != nil {
			cleanupNew()
			return lErr
		}
		liveAs = &locked
	} else if !db.IsNotFound(gErr) {
		cleanupNew()
		return gErr
	}
	if err := checkStudentCanSubmitState(liveAsgn, liveAs); err != nil {
		cleanupNew()
		return err
	}

	refKeys := make(map[string]bool)
	if liveAs != nil && liveAs.SubmissionID != nil && *liveAs.SubmissionID != "" {
		if linkedSub, sErr := qtx.GetSubmissionByID(r.Context(), *liveAs.SubmissionID); sErr == nil {
			for _, f := range parseSourceAssets(linkedSub.SourceFiles) {
				refKeys[f.Key] = true
			}
		}
	}
	var oldFilesToDelete []SourceAsset
	if liveAs != nil {
		for _, f := range parseSourceAssets(liveAs.Files) {
			if !refKeys[f.Key] {
				oldFilesToDelete = append(oldFilesToDelete, f)
			}
		}
	}

	ts := s.now()
	id := uuid.NewString()
	var subID *string
	rev := int32(1)
	tNote := ""
	isNew := true
	if liveAs != nil {
		id = liveAs.ID
		subID = liveAs.SubmissionID
		rev = liveAs.Revision + 1
		tNote = liveAs.TeacherNote
		isNew = false
	}

	saved, err := qtx.UpsertAssignmentSubmission(r.Context(), sqlcgen.UpsertAssignmentSubmissionParams{
		ID: id, AssignmentID: liveAsgn.ID, StudentID: actor.ID, SubmissionID: subID,
		Files: mustJSON(uploaded), Note: note, Revision: rev, State: "submitted",
		TeacherNote: tNote, SubmittedAt: ts, ReturnedAt: nil, UpdatedAt: ts,
	})
	if err != nil {
		cleanupNew()
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		cleanupNew()
		return err
	}
	deleteAssetsBestEffort(s.store, oldFilesToDelete)

	fileMetas := make([]StudentAssetMeta, len(uploaded))
	for i, f := range uploaded {
		fileMetas[i] = StudentAssetMeta{Index: i, Name: f.Name, Mime: f.Mime, Bytes: f.Bytes}
	}
	status := http.StatusOK
	if isNew {
		status = http.StatusCreated
	}
	s.bridge.WriteJSON(w, status, StudentSubmitResponse{
		ID: saved.ID, AssignmentID: saved.AssignmentID, Revision: saved.Revision,
		State: saved.State, Note: saved.Note, SubmittedAt: formatTime(saved.SubmittedAt),
		Files: fileMetas,
	})
	return nil
}

func itoa32(v int32) string {
	b, _ := json.Marshal(v)
	return string(b)
}
