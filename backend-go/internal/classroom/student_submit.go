package classroom

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type studentSubmitPayload struct {
	Files optUploadFiles `json:"files"`
	Note  optString      `json:"note"`
}

type studentSubmitMetaPayload struct {
	Note optString `json:"note"`
}

type studentSubmitTxOutcome struct {
	saved            sqlcgen.AssignmentSubmission
	isNew            bool
	isLate           bool
	allowLate        bool
	oldFilesToDelete []SourceAsset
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

	var jsonPayload studentSubmitPayload
	isMP := isMultipartRequest(r)
	if !isMP {
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &jsonPayload); err != nil {
			return err
		}
		if !jsonPayload.Files.Set || len(jsonPayload.Files.Value) < 1 || len(jsonPayload.Files.Value) > maxClassroomFiles {
			return errBadRequest("数据校验失败")
		}
		if jsonPayload.Note.Set && !validateSafeText(jsonPayload.Note.Value, 0, 1000) {
			return errBadRequest("数据校验失败")
		}
		for _, item := range jsonPayload.Files.Value {
			if !item.Name.Set || !item.Mime.Set || !item.Data.Set ||
				!validateSafeText(item.Name.Value, 1, 200) || !isAllowedUploadMime(item.Mime.Value) {
				return errBadRequest("数据校验失败")
			}
		}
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
	preAllowLate, err := readAssignmentAllowLate(r.Context(), s.pool, asgn.ID)
	if err != nil {
		return err
	}
	if _, err := evaluateDuePolicy(s.now(), asgn.DueAt, preAllowLate); err != nil {
		return err
	}

	nextRevHint := int32(1)
	if preAs != nil {
		nextRevHint = preAs.Revision + 1
	}
	uploadDir := "assignments/" + asgn.ID + "/students/" + actor.ID + "/rev-" + itoa32(nextRevHint)

	var note string
	var uploaded []SourceAsset
	if isMP {
		release, aErr := s.acquireUploadSlot(r.Context(), actor.ID)
		if aErr != nil {
			return aErr
		}
		defer release()
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		upRes, mErr := streamClassroomMultipart(w, r, s.store, multipartUploadOpts{
			StoragePrefix:     uploadDir,
			FileField:         "files",
			AllowedFormFields: map[string]bool{"metadata": true, "note": true},
			MinFiles:          1,
			MaxFiles:          maxClassroomFiles,
			IdleTimeout:       s.currentMultipartIdleTimeout(),
		})
		if mErr != nil {
			return mErr
		}
		uploaded = upRes.Files
		rawMeta, hasMeta := upRes.Fields["metadata"]
		rawNote, hasNote := upRes.Fields["note"]
		if hasMeta && hasNote {
			deleteAssetsBestEffort(s.store, uploaded)
			return errBadRequest("数据校验失败")
		}
		if hasMeta {
			var meta studentSubmitMetaPayload
			if err := decodeStrictJSONBytes([]byte(rawMeta), &meta); err != nil {
				deleteAssetsBestEffort(s.store, uploaded)
				return errBadRequest("数据校验失败")
			}
			if meta.Note.Set {
				note = meta.Note.Value
			}
		} else if hasNote {
			note = rawNote
		}
		if !validateSafeText(note, 0, 1000) {
			deleteAssetsBestEffort(s.store, uploaded)
			return errBadRequest("数据校验失败")
		}
	} else {
		if jsonPayload.Note.Set {
			note = jsonPayload.Note.Value
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		uploaded, err = persistBase64Uploads(r.Context(), s.store, uploadDir, jsonPayload.Files.Value, 1, maxClassroomFiles)
		if err != nil {
			return err
		}
	}

	out, err := withTxRetry(r.Context(), func() (studentSubmitTxOutcome, error) {
		return s.studentSubmitAssignmentTx(r.Context(), actor.ID, asgn.ID, note, uploaded)
	})
	if err != nil {
		deleteAssetsBestEffort(s.store, uploaded)
		return err
	}
	deleteAssetsBestEffort(s.store, out.oldFilesToDelete)

	fileMetas := make([]StudentAssetMeta, len(uploaded))
	for i, f := range uploaded {
		fileMetas[i] = StudentAssetMeta{Index: i, Name: f.Name, Mime: f.Mime, Bytes: f.Bytes}
	}
	status := http.StatusOK
	if out.isNew {
		status = http.StatusCreated
	}
	s.bridge.WriteJSON(w, status, StudentSubmitResponse{
		ID: out.saved.ID, AssignmentID: out.saved.AssignmentID, Revision: out.saved.Revision,
		State: out.saved.State, Note: out.saved.Note, IsLate: out.isLate, AllowLate: out.allowLate,
		SubmittedAt: formatTime(out.saved.SubmittedAt),
		Files:       fileMetas,
	})
	return nil
}

func (s *Service) studentSubmitAssignmentTx(
	ctx context.Context,
	studentID, assignmentID, note string,
	uploaded []SourceAsset,
) (studentSubmitTxOutcome, error) {
	var res studentSubmitTxOutcome
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return res, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	liveAsgn, err := qtx.LockAssignmentByID(ctx, assignmentID)
	if err != nil {
		if db.IsNotFound(err) {
			return res, errNotFound("记录不存在")
		}
		return res, err
	}
	if _, err := qtx.GetMembershipByClassAndStudent(ctx, sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: liveAsgn.ClassID, StudentID: studentID,
	}); err != nil {
		if db.IsNotFound(err) {
			return res, errForbidden("没有权限")
		}
		return res, err
	}

	var liveAs *sqlcgen.AssignmentSubmission
	if found, gErr := qtx.GetAssignmentSubmissionByStudent(ctx, sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: liveAsgn.ID, StudentID: studentID,
	}); gErr == nil {
		// Enforce global lock order assignments(6) -> submissions(7) -> assignment_submissions(8).
		if found.SubmissionID != nil && *found.SubmissionID != "" {
			if _, lSubErr := tx.Exec(ctx, `SELECT id FROM submissions WHERE id = $1 FOR UPDATE`, *found.SubmissionID); lSubErr != nil {
				return res, lSubErr
			}
		}
		locked, lErr := qtx.LockAssignmentSubmissionByID(ctx, found.ID)
		if lErr != nil {
			return res, lErr
		}
		liveAs = &locked
	} else if !db.IsNotFound(gErr) {
		return res, gErr
	}
	if err := checkStudentCanSubmitState(liveAsgn, liveAs); err != nil {
		return res, err
	}

	ts := s.now()
	allowLate, err := readAssignmentAllowLate(ctx, tx, liveAsgn.ID)
	if err != nil {
		return res, err
	}
	isLate, err := evaluateDuePolicy(ts, liveAsgn.DueAt, allowLate)
	if err != nil {
		return res, err
	}
	res.allowLate = allowLate
	res.isLate = isLate

	refKeys := make(map[string]bool)
	if liveAs != nil && liveAs.SubmissionID != nil && *liveAs.SubmissionID != "" {
		linkedSub, sErr := qtx.GetSubmissionByID(ctx, *liveAs.SubmissionID)
		if sErr != nil && !db.IsNotFound(sErr) {
			return res, sErr
		}
		if sErr == nil {
			for _, f := range parseSourceAssets(linkedSub.SourceFiles) {
				refKeys[f.Key] = true
			}
		}
	}
	if liveAs != nil {
		for _, f := range parseSourceAssets(liveAs.Files) {
			if !refKeys[f.Key] {
				res.oldFilesToDelete = append(res.oldFilesToDelete, f)
			}
		}
	}

	id := uuid.NewString()
	var subID *string
	rev := int32(1)
	tNote := ""
	res.isNew = true
	if liveAs != nil {
		id, subID, rev, tNote, res.isNew = liveAs.ID, liveAs.SubmissionID, liveAs.Revision+1, liveAs.TeacherNote, false
	}

	files := make([]assignmentFile, len(uploaded))
	for i, file := range uploaded {
		files[i] = assignmentFile{SourceAsset: file, Digest: file.SHA256}
	}
	saved, err := qtx.UpsertAssignmentSubmission(ctx, sqlcgen.UpsertAssignmentSubmissionParams{
		ID: id, AssignmentID: liveAsgn.ID, StudentID: studentID, SubmissionID: subID,
		Files: mustJSON(files), Note: note, Revision: rev, State: "submitted",
		TeacherNote: tNote, SubmittedAt: ts, ReturnedAt: nil, UpdatedAt: ts,
	})
	if err != nil {
		return res, err
	}
	if err := setAssignmentSubmissionIsLate(ctx, tx, saved.ID, isLate); err != nil {
		return res, err
	}
	if subID != nil && *subID != "" {
		if err := setSubmissionIsLate(ctx, tx, *subID, isLate); err != nil {
			return res, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return res, err
	}
	res.saved = saved
	return res, nil
}

func itoa32(v int32) string {
	b, _ := json.Marshal(v)
	return string(b)
}
