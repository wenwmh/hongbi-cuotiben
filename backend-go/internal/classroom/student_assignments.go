package classroom

import (
	"encoding/json"
	"net/http"
	"net/url"
	"sort"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func assignmentPriority(status, state string) int {
	if status == "open" && state == "not_submitted" {
		return 0
	}
	if status == "open" && state != "returned" {
		return 1
	}
	return 2
}

func sanitizePartsForStudent(raw json.RawMessage, showAnswers bool) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if showAnswers || string(arr) == "[]" {
		return arr
	}
	var items []map[string]any
	if err := json.Unmarshal(arr, &items); err != nil {
		return json.RawMessage("[]")
	}
	for _, it := range items {
		it["answerLatex"] = ""
		it["analysisLatex"] = ""
		it["rubric"] = []any{}
		delete(it, "comment")
		delete(it, "aiComment")
		delete(it, "feedback")
	}
	return mustJSON(items)
}

func sanitizePartResultsForStudent(raw []byte, showAnswers bool) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if showAnswers || string(arr) == "[]" {
		return arr
	}
	var items []map[string]any
	if err := json.Unmarshal(arr, &items); err != nil {
		return json.RawMessage("[]")
	}
	for _, it := range items {
		it["stepScores"] = []any{}
		if _, has := it["comment"]; has {
			it["comment"] = ""
		}
		delete(it, "aiComment")
		delete(it, "feedback")
		delete(it, "note")
		delete(it, "reason")
		delete(it, "answerLatex")
		delete(it, "analysisLatex")
	}
	return mustJSON(items)
}

func sanitizeCorrectionAiReviewForStudent(raw json.RawMessage, showAnswers bool) json.RawMessage {
	if showAnswers || len(raw) == 0 {
		return raw
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return raw
	}
	for _, k := range []string{"comment", "aiComment", "feedback", "answerLatex", "analysisLatex"} {
		delete(m, k)
	}
	return mustJSON(m)
}

func (s *Service) handleStudentListAssignments(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	rows, err := s.q.ListStudentAssignments(r.Context(), actor.ID)
	if err != nil {
		return err
	}
	aIDs := make([]string, len(rows))
	for i, row := range rows {
		aIDs[i] = row.ID
	}
	allowByAsgn, lateByAsgn, err := loadStudentAssignmentsLateState(r.Context(), s.pool, actor.ID, aIDs)
	if err != nil {
		return err
	}
	items := make([]StudentAssignmentListItem, 0, len(rows))
	for _, row := range rows {
		vis := row.State == "returned" && row.IsPublishedReturned
		var tot, mx *float64
		var retAt, tNote *string
		if vis {
			tot = row.TotalScore
			mx = row.MaxScore
			retAt = formatTimePtr(row.ReturnedAt)
			noteCopy := row.RawTeacherNote
			tNote = &noteCopy
		}
		allowLate := true
		if v, ok := allowByAsgn[row.ID]; ok {
			allowLate = v
		}
		items = append(items, StudentAssignmentListItem{
			ID: row.ID, ClassID: row.ClassID, ClassName: row.ClassName,
			Title: row.Title, Description: row.Description, DueAt: formatTimePtr(row.DueAt),
			AllowLate: allowLate, AllowResubmit: row.AllowResubmit, Status: row.Status, AttachmentCount: row.AttachmentCount,
			CreatedAt: formatTime(row.CreatedAt), State: row.State, IsLate: lateByAsgn[row.ID], Revision: row.Revision,
			FileCount: row.FileCount, SubmittedAt: formatTimePtr(row.SubmittedAt),
			TotalScore: tot, MaxScore: mx, ReturnedAt: retAt, TeacherNote: tNote,
		})
	}
	sort.Slice(items, func(i, j int) bool {
		x, y := items[i], items[j]
		px, py := assignmentPriority(x.Status, x.State), assignmentPriority(y.Status, y.State)
		if px != py {
			return px < py
		}
		if px == 0 {
			if x.DueAt != nil && y.DueAt != nil && *x.DueAt != *y.DueAt {
				return *x.DueAt < *y.DueAt
			}
			if x.DueAt != nil && y.DueAt == nil {
				return true
			}
			if x.DueAt == nil && y.DueAt != nil {
				return false
			}
		}
		if x.CreatedAt != y.CreatedAt {
			return x.CreatedAt > y.CreatedAt
		}
		return x.ID < y.ID
	})
	s.bridge.WriteJSON(w, http.StatusOK, items)
	return nil
}

func (s *Service) handleStudentGetAssignment(w http.ResponseWriter, r *http.Request) error {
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
	cls, _ := s.q.GetClassByID(r.Context(), asgn.ClassID)
	batch, err := s.q.GetBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	var asPtr *sqlcgen.AssignmentSubmission
	if asRow, gErr := s.q.GetAssignmentSubmissionByStudent(r.Context(), sqlcgen.GetAssignmentSubmissionByStudentParams{
		AssignmentID: asgn.ID, StudentID: actor.ID,
	}); gErr == nil {
		asPtr = &asRow
	} else if !db.IsNotFound(gErr) {
		return gErr
	}

	now := s.now()
	allowLate, err := readAssignmentAllowLate(r.Context(), s.pool, asgn.ID)
	if err != nil {
		return err
	}
	state := "not_submitted"
	isLate := false
	var subSummary *StudentSubmissionSummary
	if asPtr != nil {
		state = asPtr.State
		isLate, err = readAssignmentSubmissionIsLate(r.Context(), s.pool, asPtr.ID)
		if err != nil {
			return err
		}
		asFiles := parseSourceAssets(asPtr.Files)
		fMetas := make([]StudentAssetMeta, len(asFiles))
		for i, f := range asFiles {
			fMetas[i] = StudentAssetMeta{Index: i, Name: f.Name, Mime: f.Mime, Bytes: f.Bytes}
		}
		subSummary = &StudentSubmissionSummary{
			ID: asPtr.ID, Revision: asPtr.Revision, State: asPtr.State,
			Note: asPtr.Note, IsLate: isLate, SubmittedAt: formatTime(asPtr.SubmittedAt), Files: fMetas,
		}
	}
	pastDueLocked := !allowLate && asgn.DueAt != nil && now.After(*asgn.DueAt)
	canSubmit := asgn.Status == "open" && !pastDueLocked && (state == "not_submitted" || (state == "submitted" && asgn.AllowResubmit))

	var feedback *StudentAssignmentFeedback
	if asPtr != nil && asPtr.State == "returned" && asPtr.SubmissionID != nil && batch.Published {
		feedback, err = s.buildStudentAssignmentFeedback(r, actor.ID, asgn, batch, *asPtr)
		if err != nil {
			return err
		}
	}

	atts := parseSourceAssets(asgn.Attachments)
	attMetas := make([]StudentAssetMeta, len(atts))
	for i, att := range atts {
		attMetas[i] = StudentAssetMeta{Index: i, Name: att.Name, Mime: att.Mime, Bytes: att.Bytes}
	}
	s.bridge.WriteJSON(w, http.StatusOK, StudentAssignmentDetailView{
		ID: asgn.ID, ClassID: asgn.ClassID, ClassName: cls.Name, Title: asgn.Title,
		Description: asgn.Description, DueAt: formatTimePtr(asgn.DueAt), AllowLate: allowLate, AllowResubmit: asgn.AllowResubmit,
		Status: asgn.Status, CreatedAt: formatTime(asgn.CreatedAt), UpdatedAt: formatTime(asgn.UpdatedAt),
		Attachments: attMetas, State: state, IsLate: isLate, CanSubmit: canSubmit, Submission: subSummary, Feedback: feedback,
	})
	return nil
}

func (s *Service) buildStudentAssignmentFeedback(
	r *http.Request,
	studentID string,
	asgn sqlcgen.Assignment,
	batch sqlcgen.GetBatchByIDRow,
	as sqlcgen.AssignmentSubmission,
) (*StudentAssignmentFeedback, error) {
	sub, err := s.q.GetSubmissionByID(r.Context(), *as.SubmissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	if deref(sub.StudentID) != studentID || sub.BatchID != batch.ID {
		return nil, nil
	}
	rawResults, err := s.q.ListQuestionResultsBySubmission(r.Context(), sub.ID)
	if err != nil {
		return nil, err
	}
	results, err := withHistoricalIDs(r.Context(), s.q, rawResults)
	if err != nil {
		return nil, err
	}

	batchHasFormal := false
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	var poolQIDs []string
	if batch.PaperID != nil && *batch.PaperID != "" {
		if p, pErr := s.q.GetPaperByID(r.Context(), *batch.PaperID); pErr == nil {
			batchHasFormal = !isAutoDraftPaper(p.SourceKind, p.SourceFiles)
		}
		pqs, pErr := s.q.ListPaperQuestionsLiteByPaper(r.Context(), *batch.PaperID)
		if pErr != nil {
			return nil, pErr
		}
		for _, pq := range pqs {
			pqByID[pq.ID] = sqlcgen.ListPaperQuestionsLiteByIDsRow(pq)
			poolQIDs = append(poolQIDs, pq.QuestionID)
		}
	}
	for _, qr := range results {
		poolQIDs = append(poolQIDs, deref(qr.QuestionID))
	}
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)
	if uq := uniqueStrings(poolQIDs); len(uq) > 0 {
		pRows, pErr := s.q.ListPoolQuestionsLiteByIDs(r.Context(), uq)
		if pErr != nil {
			return nil, pErr
		}
		for _, pq := range pRows {
			if pq.OwnerID == batch.OwnerID {
				poolByID[pq.ID] = pq
			}
		}
	}
	draftByNo := make(map[string]draftStandardQ)
	if ds := parseDraftStandard(batch.DraftStandard); ds != nil && ds.Status == "ready" {
		for _, dq := range ds.Questions {
			draftByNo[normalizeQuestionNo(dq.No)] = dq
		}
	}

	show := batch.ShowAnswers
	fbResults := make([]StudentFeedbackResult, 0, len(results))
	for _, qr := range results {
		slotID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
		var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
		if pq, ok := pqByID[slotID]; ok {
			slotPtr = &pq
		}
		resQID := deref(qr.QuestionID)
		if resQID == "" && slotPtr != nil {
			resQID = slotPtr.QuestionID
		}
		pq := matchingSlot(qr.QuestionID, slotPtr)
		var poolQ *sqlcgen.ListPoolQuestionsLiteByIDsRow
		if pqPool, ok := poolByID[resQID]; ok && resQID != "" {
			poolQ = &pqPool
		}
		var dq *draftStandardQ
		if (pq == nil && slotID == "" && deref(qr.QuestionID) == "") || (!batchHasFormal && pq != nil) {
			if d, ok := draftByNo[normalizeQuestionNo(qr.QuestionNo)]; ok {
				dq = &d
			}
		}

		rawParts, opts, structOpts, optLayout, figKind, ansSrc := pickQuestionDisplayFields(pq, poolQ)
		var pqStem, pqAns, pqAnal, poolStem, poolAns, poolAnal, dqStem, dqAns, dqAnal string
		var figSvg *string
		hasFigImg := false
		rubric := json.RawMessage("[]")
		if pq != nil {
			pqStem, pqAns, pqAnal = pq.StemLatex, pq.AnswerLatex, pq.AnalysisLatex
			figSvg = pq.FigureSvg
			hasFigImg = deref(pq.FigureImageKey) != ""
			if hasNonEmptyArray(pq.Rubric) {
				rubric = nonEmptyJSONArray(pq.Rubric)
			}
		}
		if poolQ != nil {
			poolStem, poolAns, poolAnal = poolQ.StemLatex, poolQ.AnswerLatex, poolQ.AnalysisLatex
			if figSvg == nil {
				figSvg = poolQ.FigureSvg
			}
			hasFigImg = hasFigImg || deref(poolQ.FigureImageKey) != ""
			if string(rubric) == "[]" && hasNonEmptyArray(poolQ.Rubric) {
				rubric = nonEmptyJSONArray(poolQ.Rubric)
			}
		}
		if dq != nil {
			dqStem, dqAns, dqAnal = dq.StemLatex, dq.AnswerLatex, dq.AnalysisLatex
			if string(rubric) == "[]" && hasNonEmptyArray(dq.Rubric) {
				rubric = nonEmptyJSONArray(dq.Rubric)
			}
		}

		var figURL *string
		if hasFigImg {
			u := "/api/student/assignments/" + url.PathEscape(asgn.ID) + "/results/" + url.PathEscape(qr.ID) + "/figure"
			figURL = &u
		}
		stepScores := json.RawMessage("[]")
		ansLatex, analLatex, comment := "", "", ""
		if show {
			stepScores = nonEmptyJSONArray(qr.StepScores)
			ansLatex = firstNonEmpty(pqAns, poolAns, dqAns)
			analLatex = firstNonEmpty(pqAnal, poolAnal, dqAnal)
			comment = qr.Comment
		} else {
			rubric = json.RawMessage("[]")
		}

		fbResults = append(fbResults, StudentFeedbackResult{
			ID: qr.ID, QuestionID: strPtrOrNil(resQID), QuestionNo: qr.QuestionNo,
			Page: qr.Page, Pages: nonEmptyJSONArray(qr.Pages), AnchorY: qr.AnchorY,
			SelectedOption: qr.SelectedOption, PartResults: sanitizePartResultsForStudent(qr.PartResults, show),
			Verdict: qr.Verdict, Score: qr.Score, MaxScore: qr.MaxScore,
			StudentAnswerLatex: qr.StudentAnswerLatex, Comment: comment,
			StepScores: stepScores, ErrorTag: qr.ErrorTag,
			StemLatex:         firstNonEmpty(pqStem, poolStem, dqStem, deref(qr.WrongExcerptLatex)),
			OptionsJson:       opts,
			StructuredOptions: structOpts,
			OptionLayout:      optLayout,
			Parts:             sanitizePartsForStudent(rawParts, show),
			FigureKind:        figKind,
			AnswerSource:      ansSrc,
			FigureSvg:         figSvg,
			FigureImageURL:    figURL,
			AnswerLatex:       ansLatex,
			AnalysisLatex:     analLatex,
			Rubric:            rubric,
			AnswerSliceURL:    buildAnswerSliceURL(qr),
		})
	}
	return &StudentAssignmentFeedback{
		TotalScore: sub.TotalScore, MaxScore: sub.MaxScore, TeacherNote: as.TeacherNote,
		ReturnedAt: formatTimePtr(as.ReturnedAt), PageCount: sub.PageCount,
		ShowAnswers: show, Results: fbResults,
	}, nil
}
