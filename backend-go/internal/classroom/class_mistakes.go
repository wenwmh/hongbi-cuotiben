package classroom

import (
	"net/http"
	"sort"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const maxFigureServingBytes = 12 * 1024 * 1024

func (s *Service) handleClassStudentMistakes(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "studentId"))
	if err != nil {
		return err
	}
	cls, err := s.q.GetClassByID(r.Context(), cid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}
	if _, err := s.q.GetMembershipByClassAndStudent(r.Context(), sqlcgen.GetMembershipByClassAndStudentParams{
		ClassID: cls.ID, StudentID: sid,
	}); err != nil {
		if db.IsNotFound(err) {
			return errNotFound("该学生不属于当前班级")
		}
		return err
	}
	stuUser, err := s.q.GetUserByID(r.Context(), sid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}

	scope, err := s.historyFilter(r.URL.Query())
	if err != nil {
		return err
	}
	emptyResp := ClassStudentMistakesResponse{
		ClassID: cls.ID, ClassName: cls.Name,
		StudentID: stuUser.ID, StudentUsername: stuUser.Username, DisplayName: stuUser.DisplayName,
		Items: []ClassStudentMistakeItem{},
	}

	// P0 privacy redline: strictly filter by cls.OwnerID AND cls.ID (never actor.ID, never cross-class!).
	clsIDCopy := cls.ID
	classBatches, err := s.q.ListClassBatches(r.Context(), sqlcgen.ListClassBatchesParams{
		OwnerID: cls.OwnerID, ClassID: &clsIDCopy,
	})
	if err != nil {
		return err
	}
	if len(classBatches) == 0 {
		s.bridge.WriteJSON(w, http.StatusOK, emptyResp)
		return nil
	}

	batchByID := make(map[string]sqlcgen.ListClassBatchesRow, len(classBatches))
	batchIDs := make([]string, 0, len(classBatches))
	for _, b := range classBatches {
		if b.OwnerID == cls.OwnerID && deref(b.ClassID) == cls.ID {
			batchByID[b.ID] = b
			batchIDs = append(batchIDs, b.ID)
		}
	}
	stuIDCopy := stuUser.ID
	subs, err := s.q.ListStudentSubmissionsInBatches(r.Context(), sqlcgen.ListStudentSubmissionsInBatchesParams{
		Column1: batchIDs, StudentID: &stuIDCopy,
	})
	if err != nil {
		return err
	}
	if len(subs) == 0 {
		s.bridge.WriteJSON(w, http.StatusOK, emptyResp)
		return nil
	}

	subByID := make(map[string]sqlcgen.ListStudentSubmissionsInBatchesRow, len(subs))
	subIDs := make([]string, 0, len(subs))
	for _, sub := range subs {
		if deref(sub.StudentID) == stuUser.ID {
			if _, ok := batchByID[sub.BatchID]; ok {
				subByID[sub.ID] = sub
				subIDs = append(subIDs, sub.ID)
			}
		}
	}

	asgns, err := s.q.ListAssignmentsByBatchIDs(r.Context(), batchIDs)
	if err != nil {
		return err
	}
	asgnByBatchID := make(map[string]sqlcgen.Assignment)
	var asgnIDs []string
	for _, a := range asgns {
		if a.OwnerID == cls.OwnerID && a.ClassID == cls.ID {
			asgnByBatchID[a.BatchID] = a
			asgnIDs = append(asgnIDs, a.ID)
		}
	}
	asSubByAsgnID := make(map[string]sqlcgen.AssignmentSubmission)
	if len(asgnIDs) > 0 {
		asRows, aErr := s.q.ListStudentAssignmentSubmissions(r.Context(), sqlcgen.ListStudentAssignmentSubmissionsParams{
			StudentID: stuUser.ID, Column2: asgnIDs,
		})
		if aErr != nil {
			return aErr
		}
		for _, as := range asRows {
			asSubByAsgnID[as.AssignmentID] = as
		}
	}

	rawQRs, err := s.q.ListQuestionResultsBySubmissions(r.Context(), subIDs)
	if err != nil {
		return err
	}
	convQRs := make([]sqlcgen.ListQuestionResultsBySubmissionRow, len(rawQRs))
	for i, r := range rawQRs {
		convQRs[i] = sqlcgen.ListQuestionResultsBySubmissionRow(r)
	}
	qrs, err := withHistoricalIDs(r.Context(), s.q, convQRs)
	if err != nil {
		return err
	}

	qrIDSet := make(map[string]bool, len(qrs))
	var qrIDs, classQIDs []string
	for _, qr := range qrs {
		qrIDSet[qr.ID] = true
		qrIDs = append(qrIDs, qr.ID)
		if qr.QuestionID != nil && *qr.QuestionID != "" {
			classQIDs = append(classQIDs, *qr.QuestionID)
		}
	}
	classQIDs = uniqueStrings(classQIDs)

	tmByQR := make(map[string]sqlcgen.GetMistakeLiteByIDRow)
	smByQR := make(map[string]sqlcgen.GetMistakeLiteByIDRow)
	smByQID := make(map[string]sqlcgen.GetMistakeLiteByIDRow)

	loadMistakes := func(ownerID string, targetByQR, targetByQID map[string]sqlcgen.GetMistakeLiteByIDRow) error {
		var all []sqlcgen.GetMistakeLiteByIDRow
		if len(qrIDs) > 0 {
			rows, e := s.q.ListMistakesLiteByOwnerAndResultIDs(r.Context(), sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
				OwnerID: ownerID, Column2: qrIDs,
			})
			if e != nil {
				return e
			}
			for _, m := range rows {
				all = append(all, sqlcgen.GetMistakeLiteByIDRow(m))
			}
		}
		if len(classQIDs) > 0 {
			rows, e := s.q.ListMistakesLiteByOwnerAndQuestionIDs(r.Context(), sqlcgen.ListMistakesLiteByOwnerAndQuestionIDsParams{
				OwnerID: ownerID, Column2: classQIDs,
			})
			if e != nil {
				return e
			}
			for _, m := range rows {
				all = append(all, sqlcgen.GetMistakeLiteByIDRow(m))
			}
		}
		for _, m := range all {
			if m.OwnerID != ownerID {
				continue
			}
			if m.QuestionResultID != nil && qrIDSet[*m.QuestionResultID] {
				targetByQR[*m.QuestionResultID] = m
			}
			for _, rid := range parseStringSlice(m.HistoryResultIds) {
				if qrIDSet[rid] {
					if _, exists := targetByQR[rid]; !exists {
						targetByQR[rid] = m
					}
				}
			}
			if targetByQID != nil && m.QuestionID != nil && *m.QuestionID != "" {
				if _, exists := targetByQID[*m.QuestionID]; !exists {
					targetByQID[*m.QuestionID] = m
				}
			}
		}
		return nil
	}
	if err := loadMistakes(cls.OwnerID, tmByQR, nil); err != nil {
		return err
	}
	if err := loadMistakes(stuUser.ID, smByQR, smByQID); err != nil {
		return err
	}

	var pqIDs []string
	allPoolQIDs := append([]string{}, classQIDs...)
	for _, qr := range qrs {
		if id := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID)); id != "" {
			pqIDs = append(pqIDs, id)
		}
	}
	for _, tm := range tmByQR {
		pqIDs = append(pqIDs, deref(tm.PaperQuestionID))
		allPoolQIDs = append(allPoolQIDs, deref(tm.QuestionID))
	}
	for _, sm := range smByQR {
		pqIDs = append(pqIDs, deref(sm.PaperQuestionID))
		allPoolQIDs = append(allPoolQIDs, deref(sm.QuestionID))
	}

	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	if upq := uniqueStrings(pqIDs); len(upq) > 0 {
		rows, pErr := s.q.ListPaperQuestionsLiteByIDs(r.Context(), upq)
		if pErr != nil {
			return pErr
		}
		for _, pq := range rows {
			if pq.OwnerID == cls.OwnerID {
				pqByID[pq.ID] = pq
			}
		}
	}
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)
	if uq := uniqueStrings(allPoolQIDs); len(uq) > 0 {
		rows, pErr := s.q.ListPoolQuestionsLiteByIDs(r.Context(), uq)
		if pErr != nil {
			return pErr
		}
		for _, pq := range rows {
			if pq.OwnerID == cls.OwnerID {
				poolByID[pq.ID] = pq
			}
		}
	}

	var candQRs []sqlcgen.ListQuestionResultsBySubmissionRow
	for _, qr := range qrs {
		_, hasTM := tmByQR[qr.ID]
		_, hasSM := smByQR[qr.ID]
		if qr.Verdict != "correct" || hasTM || hasSM {
			candQRs = append(candQRs, qr)
		}
	}
	sort.Slice(candQRs, func(i, j int) bool {
		qa, qb := candQRs[i], candQRs[j]
		sa, sb := subByID[qa.SubmissionID], subByID[qb.SubmissionID]
		ba, bb := batchByID[sa.BatchID], batchByID[sb.BatchID]
		if !ba.CreatedAt.Equal(bb.CreatedAt) {
			return ba.CreatedAt.After(bb.CreatedAt)
		}
		if !sa.CreatedAt.Equal(sb.CreatedAt) {
			return sa.CreatedAt.After(sb.CreatedAt)
		}
		if qa.OrderIndex != qb.OrderIndex {
			return qa.OrderIndex < qb.OrderIndex
		}
		if cmp := naturalQuestionCompare(qa.QuestionNo, qb.QuestionNo); cmp != 0 {
			return cmp < 0
		}
		return qa.ID < qb.ID
	})

	wrongCountByQID := make(map[string]int32)
	for _, qr := range candQRs {
		if qr.Verdict == "correct" {
			continue
		}
		slotID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
		var sp *sqlcgen.ListPaperQuestionsLiteByIDsRow
		if pq, ok := pqByID[slotID]; ok {
			sp = &pq
		}
		mp := matchingSlot(qr.QuestionID, sp)
		qid := deref(qr.QuestionID)
		if qid == "" && mp != nil {
			qid = mp.QuestionID
		}
		if qid != "" {
			wrongCountByQID[qid]++
		}
	}

	items := make([]ClassStudentMistakeItem, 0, len(candQRs))
	var retCnt, corrCnt, mastCnt int
	for _, qr := range candQRs {
		item := buildClassStudentMistakeItem(cls.ID, stuUser.ID, qr, subByID[qr.SubmissionID], batchByID[subByID[qr.SubmissionID].BatchID], asgnByBatchID, asSubByAsgnID, tmByQR, smByQR, smByQID, pqByID, poolByID, wrongCountByQID)
		items = append(items, item)
	}
	items, err = s.classHistory(r.Context(), sid, cls.OwnerID, cls.ID, scope, items)
	if err != nil {
		return err
	}
	for _, item := range items {
		if item.Returned {
			retCnt++
		}
		if item.StudentCorrected {
			corrCnt++
		}
		if item.StudentMastered {
			mastCnt++
		}
	}

	s.bridge.WriteJSON(w, http.StatusOK, ClassStudentMistakesResponse{
		ClassID: cls.ID, ClassName: cls.Name,
		StudentID: stuUser.ID, StudentUsername: stuUser.Username, DisplayName: stuUser.DisplayName,
		Summary: ClassStudentMistakesSummary{
			TotalCount: len(items), ReturnedCount: retCnt,
			CorrectedCount: corrCnt, PendingCount: len(items) - corrCnt, MasteredCount: mastCnt,
		},
		Items: items,
	})
	return nil
}
