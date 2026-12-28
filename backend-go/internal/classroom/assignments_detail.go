package classroom

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func (s *Service) readOwnedAssignment(ctx context.Context, actor Actor, id string) (sqlcgen.Assignment, error) {
	asgn, err := s.q.GetAssignmentByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Assignment{}, errNotFound("记录不存在")
		}
		return sqlcgen.Assignment{}, err
	}
	if err := checkOwner(actor, asgn.OwnerID); err != nil {
		return sqlcgen.Assignment{}, err
	}
	return asgn, nil
}

func (s *Service) buildAssignmentDetail(ctx context.Context, asgn sqlcgen.Assignment) (AssignmentDetailView, error) {
	cls, _ := s.q.GetClassByID(ctx, asgn.ClassID)
	batch, err := s.q.GetBatchByID(ctx, asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return AssignmentDetailView{}, errNotFound("记录不存在")
		}
		return AssignmentDetailView{}, err
	}
	members, err := s.q.ListClassMemberships(ctx, asgn.ClassID)
	if err != nil {
		return AssignmentDetailView{}, err
	}
	asList, err := s.q.ListAssignmentSubmissionsByAssignment(ctx, asgn.ID)
	if err != nil {
		return AssignmentDetailView{}, err
	}
	subs, err := s.q.ListSubmissionsByBatch(ctx, asgn.BatchID)
	if err != nil {
		return AssignmentDetailView{}, err
	}
	allowLate, err := readAssignmentAllowLate(ctx, s.pool, asgn.ID)
	if err != nil {
		return AssignmentDetailView{}, err
	}
	asIDs := make([]string, len(asList))
	for i, as := range asList {
		asIDs[i] = as.ID
	}
	lateByAsID, err := loadAssignmentSubmissionsIsLateMap(ctx, s.pool, asIDs)
	if err != nil {
		return AssignmentDetailView{}, err
	}

	autoDraft := false
	if batch.PaperID != nil && *batch.PaperID != "" {
		if p, pErr := s.q.GetPaperByID(ctx, *batch.PaperID); pErr == nil {
			autoDraft = isAutoDraftPaper(p.SourceKind, p.SourceFiles)
		}
	}

	subByID := make(map[string]sqlcgen.ListSubmissionsByBatchRow, len(subs))
	for _, sub := range subs {
		subByID[sub.ID] = sub
	}
	asByStu := make(map[string]sqlcgen.AssignmentSubmission, len(asList))
	rosterSet := make(map[string]bool)
	for _, m := range members {
		rosterSet[m.StudentID] = true
	}
	for _, as := range asList {
		asByStu[as.StudentID] = as
		rosterSet[as.StudentID] = true
	}

	var allStuIDs []string
	for sid := range rosterSet {
		allStuIDs = append(allStuIDs, sid)
	}
	userByID := make(map[string]sqlcgen.ListUsersByIDsRow, len(allStuIDs))
	if len(allStuIDs) > 0 {
		uRows, uErr := s.q.ListUsersByIDs(ctx, allStuIDs)
		if uErr != nil {
			return AssignmentDetailView{}, uErr
		}
		for _, u := range uRows {
			userByID[u.ID] = u
		}
	}

	var gradingCnt, gradedCnt, reviewCnt, returnedCnt int
	for _, as := range asList {
		var sub *sqlcgen.ListSubmissionsByBatchRow
		if as.SubmissionID != nil {
			if sv, ok := subByID[*as.SubmissionID]; ok {
				sub = &sv
			}
		}
		if as.State == "grading" && (sub == nil || sub.Status != "failed") {
			gradingCnt++
		}
		if as.State == "graded" || as.State == "returned" {
			gradedCnt++
		}
		if as.State == "returned" {
			returnedCnt++
		}
		if sub != nil && sub.NeedsReviewCount > 0 {
			reviewCnt++
		}
	}

	roster := make([]AssignmentRosterRow, 0, len(allStuIDs))
	for _, sid := range allStuIDs {
		uname := firstNonEmpty(userByID[sid].Username, sid)
		row := AssignmentRosterRow{
			StudentID:   sid,
			Username:    uname,
			DisplayName: userByID[sid].DisplayName,
			State:       "not_submitted",
		}
		if as, ok := asByStu[sid]; ok {
			files := parseSourceAssets(as.Files)
			row.State = as.State
			row.Revision = as.Revision
			row.FileCount = len(files)
			row.Note = as.Note
			row.IsLate = lateByAsID[as.ID]
			row.SubmittedAt = formatTimePtr(&as.SubmittedAt)
			row.ReturnedAt = formatTimePtr(as.ReturnedAt)
			row.TeacherNote = as.TeacherNote
			row.SubmissionID = as.SubmissionID
			if as.SubmissionID != nil {
				if sub, sOK := subByID[*as.SubmissionID]; sOK {
					st := sub.Status
					row.SubmissionStatus = &st
					row.TotalScore = sub.TotalScore
					row.MaxScore = sub.MaxScore
					row.NeedsReviewCount = sub.NeedsReviewCount
					row.SubmissionError = sub.Error
				}
			}
		}
		roster = append(roster, row)
	}
	sort.Slice(roster, func(i, j int) bool {
		if roster[i].Username != roster[j].Username {
			return roster[i].Username < roster[j].Username
		}
		return roster[i].StudentID < roster[j].StudentID
	})

	effPaperID := batch.PaperID
	if autoDraft {
		effPaperID = nil
	}
	snapshot, err := readQuestionSnapshot(asgn.QuestionSnapshot)
	if err != nil {
		return AssignmentDetailView{}, err
	}
	return AssignmentDetailView{
		HasQuestionSnapshot: len(snapshot) > 0, QuestionSnapshotCount: len(snapshot),
		ID: asgn.ID, OwnerID: asgn.OwnerID, ClassID: asgn.ClassID, BatchID: asgn.BatchID,
		Title: asgn.Title, Description: asgn.Description, Attachments: parseSourceAssets(asgn.Attachments),
		DueAt: formatTimePtr(asgn.DueAt), AllowLate: allowLate, AllowResubmit: asgn.AllowResubmit, Status: asgn.Status,
		CreatedAt: formatTime(asgn.CreatedAt), UpdatedAt: formatTime(asgn.UpdatedAt),
		ClassName: cls.Name, ShowAnswers: batch.ShowAnswers,
		Batch: AssignmentBatchSummary{
			ID: batch.ID, Title: batch.Title, PaperID: effPaperID, ProviderID: batch.ProviderID,
			PromptTemplateID: batch.PromptTemplateID, HighRes: batch.HighRes,
			SolveBeforeGrade: batch.SolveBeforeGrade, RecheckMode: batch.RecheckMode,
			Published: batch.Published, ShowAnswers: batch.ShowAnswers,
			ReferenceText: batch.ReferenceText, Instructions: batch.Instructions,
		},
		Counts: AssignmentCounts{
			StudentCount: len(rosterSet), SubmittedCount: len(asList), GradingCount: gradingCnt,
			GradedCount: gradedCnt, NeedsReviewCount: reviewCnt, ReturnedCount: returnedCnt,
		},
		Roster: roster,
	}, nil
}

func (s *Service) handleListAssignments(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	classID := strings.TrimSpace(q.Get("classId"))
	batchID := strings.TrimSpace(q.Get("batchId"))
	if classID != "" {
		if _, err := validateID(classID); err != nil {
			return err
		}
		cls, cErr := s.q.GetClassByID(r.Context(), classID)
		if cErr != nil {
			if db.IsNotFound(cErr) {
				return errNotFound("记录不存在")
			}
			return cErr
		}
		if err := checkOwner(actor, cls.OwnerID); err != nil {
			return err
		}
	}
	if batchID != "" {
		if _, err := validateID(batchID); err != nil {
			return err
		}
	}
	ownerScope := actor.ID
	if actor.Role == "admin" {
		ownerScope = ""
	}
	rows, err := s.q.ListAssignmentSummaries(r.Context(), sqlcgen.ListAssignmentSummariesParams{
		OwnerID: ownerScope, ClassID: classID, BatchID: batchID,
	})
	if err != nil {
		return err
	}
	aIDs := make([]string, len(rows))
	for i, row := range rows {
		aIDs[i] = row.ID
	}
	allowByID, err := loadAssignmentsAllowLateMap(r.Context(), s.pool, aIDs)
	if err != nil {
		return err
	}
	out := make([]AssignmentSummaryView, 0, len(rows))
	for _, row := range rows {
		paperID := row.PaperID
		if row.IsAutoDraftPaper {
			paperID = nil
		}
		allowLate := true
		if v, ok := allowByID[row.ID]; ok {
			allowLate = v
		}
		out = append(out, AssignmentSummaryView{
			HasQuestionSnapshot: row.QuestionSnapshotCount > 0, QuestionSnapshotCount: int(row.QuestionSnapshotCount),
			ID: row.ID, OwnerID: row.OwnerID, ClassID: row.ClassID, BatchID: row.BatchID,
			Title: row.Title, Description: row.Description, Attachments: parseSourceAssets(row.Attachments),
			DueAt: formatTimePtr(row.DueAt), AllowLate: allowLate, AllowResubmit: row.AllowResubmit, Status: row.Status,
			CreatedAt: formatTime(row.CreatedAt), UpdatedAt: formatTime(row.UpdatedAt),
			ClassName: row.ClassName, PaperID: paperID, ShowAnswers: row.ShowAnswers,
			Counts: AssignmentCounts{
				StudentCount: int(row.StudentCount), SubmittedCount: int(row.SubmittedCount),
				GradingCount: int(row.GradingCount), GradedCount: int(row.GradedCount),
				NeedsReviewCount: int(row.NeedsReviewCount), ReturnedCount: int(row.ReturnedCount),
			},
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleGetAssignment(w http.ResponseWriter, r *http.Request) error {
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
	detail, err := s.buildAssignmentDetail(r.Context(), asgn)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, detail)
	return nil
}
