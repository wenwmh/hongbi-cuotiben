package classroom

import (
	"encoding/json"
	"net/url"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

func buildClassStudentMistakeItem(
	classID, studentID string,
	qr sqlcgen.ListQuestionResultsBySubmissionRow,
	sub sqlcgen.ListStudentSubmissionsInBatchesRow,
	batch sqlcgen.ListClassBatchesRow,
	asgnByBatchID map[string]sqlcgen.Assignment,
	asSubByAsgnID map[string]sqlcgen.AssignmentSubmission,
	tmByQR, smByQR, smByQID map[string]sqlcgen.GetMistakeLiteByIDRow,
	pqByID map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow,
	poolByID map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow,
	wrongCountByQID map[string]int32,
) ClassStudentMistakeItem {
	asgn, hasAsgn := asgnByBatchID[batch.ID]
	var asSub *sqlcgen.AssignmentSubmission
	if hasAsgn {
		if v, ok := asSubByAsgnID[asgn.ID]; ok {
			asSub = &v
		}
	}
	tmRaw, hasTM := tmByQR[qr.ID]
	smRaw, hasSMByQR := smByQR[qr.ID]
	returned := hasSMByQR || (asSub != nil && asSub.State == "returned" && deref(asSub.SubmissionID) == sub.ID)
	var stuRow *sqlcgen.GetMistakeLiteByIDRow
	if returned {
		if hasSMByQR {
			v := smRaw
			stuRow = &v
		} else if qr.QuestionID != nil {
			if v, ok := smByQID[*qr.QuestionID]; ok {
				vc := v
				stuRow = &vc
			}
		}
	}

	pqID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
	if pqID == "" && hasTM {
		pqID = deref(tmRaw.PaperQuestionID)
	}
	if pqID == "" && stuRow != nil {
		pqID = deref(stuRow.PaperQuestionID)
	}
	var slot *sqlcgen.ListPaperQuestionsLiteByIDsRow
	if pq, ok := pqByID[pqID]; ok {
		slot = &pq
	}
	resQID := deref(qr.QuestionID)
	if resQID == "" && hasTM {
		resQID = deref(tmRaw.QuestionID)
	}
	if resQID == "" && stuRow != nil {
		resQID = deref(stuRow.QuestionID)
	}
	if resQID == "" && slot != nil {
		resQID = slot.QuestionID
	}
	pq := matchingSlot(strPtrOrNil(resQID), slot)
	var poolQ *sqlcgen.ListPoolQuestionsLiteByIDsRow
	if pqPool, ok := poolByID[resQID]; ok && resQID != "" {
		poolQ = &pqPool
	}
	var tm, sm *sqlcgen.GetMistakeLiteByIDRow
	if hasTM {
		v := historicalMistakeView(tmRaw, &qr, slot, poolQ)
		tm = &v
	}
	if stuRow != nil {
		v := historicalMistakeView(*stuRow, &qr, slot, poolQ)
		sm = &v
	}

	var dq *draftStandardQ
	if (resQID == "" || pq != nil) && (pq != nil || pqID == "") && (pq == nil || pq.AnalysisLatex == "") {
		if ds := parseDraftStandard(batch.DraftStandard); ds != nil && ds.Status == "ready" {
			nNo := normalizeQuestionNo(qr.QuestionNo)
			for i := range ds.Questions {
				if normalizeQuestionNo(ds.Questions[i].No) == nNo {
					dq = &ds.Questions[i]
					break
				}
			}
		}
	}

	var figURL *string
	figMode := "auto"
	switch {
	case tm != nil && deref(tm.FigureImageKey) != "":
		u := "/api/mistakes/" + url.PathEscape(tm.ID) + "/figure?v=" + url.QueryEscape(*tm.FigureImageKey)
		figURL, figMode = &u, tm.FigureMode
	case pq != nil && deref(pq.FigureImageKey) != "":
		u := "/api/papers/" + url.PathEscape(pq.PaperID) + "/questions/" + url.PathEscape(pq.ID) + "/figure?v=" + url.QueryEscape(*pq.FigureImageKey)
		figURL, figMode = &u, pq.FigureMode
	case pq == nil && poolQ != nil && deref(poolQ.FigureImageKey) != "":
		u := "/api/questions/" + url.PathEscape(poolQ.ID) + "/figure?v=" + url.QueryEscape(*poolQ.FigureImageKey)
		figURL, figMode = &u, poolQ.FigureMode
	case sm != nil && deref(sm.FigureImageKey) != "":
		u := "/api/classes/" + url.PathEscape(classID) + "/students/" + url.PathEscape(studentID) + "/mistakes/" + url.PathEscape(qr.ID) + "/figure?v=" + url.QueryEscape(*sm.FigureImageKey)
		figURL, figMode = &u, sm.FigureMode
	case tm != nil && tm.FigureSvg != nil:
		figMode = tm.FigureMode
	case pq != nil && pq.FigureSvg != nil:
		figMode = pq.FigureMode
	case sm != nil && sm.FigureSvg != nil:
		figMode = sm.FigureMode
	}

	var corrs []CorrectionRecord
	stuMastered := false
	if sm != nil {
		corrs = parseCorrections(sm.Corrections)
		stuMastered = sm.Mastered
	}
	var latestAt, latestAns, latestNote, aiVerdict, aiSummary *string
	hasCorrImg := false
	if len(corrs) > 0 {
		lc := corrs[len(corrs)-1]
		latestAt = &lc.CreatedAt
		latestAns = strPtrOrNil(strings.TrimSpace(lc.Answer))
		n := ""
		if lc.Note != nil {
			n = strings.TrimSpace(*lc.Note)
		}
		latestNote = strPtrOrNil(firstNonEmpty(n, deref(latestAns)))
		hasCorrImg = deref(lc.ImageKey) != ""
		if len(lc.AiReview) > 0 {
			var rev struct {
				Verdict string `json:"verdict"`
				Summary string `json:"summary"`
			}
			if json.Unmarshal(lc.AiReview, &rev) == nil {
				aiVerdict = strPtrOrNil(rev.Verdict)
				aiSummary = strPtrOrNil(rev.Summary)
			}
		}
	}

	attemptCnt := int32(1)
	if sm != nil && sm.AttemptCount > 0 {
		attemptCnt = sm.AttemptCount
	} else if resQID != "" && wrongCountByQID[resQID] > 1 {
		attemptCnt = wrongCountByQID[resQID]
	}

	var tmID, pqIDOut *string
	var tmStem, tmAnal, smStem, smTitle, tmTitle string
	var figSvg *string
	createdAt := formatTime(qr.UpdatedAt)
	if tm != nil {
		idCopy := tm.ID
		tmID = &idCopy
		tmStem, tmAnal, tmTitle = tm.StemLatex, tm.AnalysisLatex, tm.Title
		figSvg = tm.FigureSvg
		createdAt = formatTime(tm.CreatedAt)
	} else if sm != nil {
		createdAt = formatTime(sm.CreatedAt)
	}
	if sm != nil {
		smStem, smTitle = sm.StemLatex, sm.Title
		if figSvg == nil {
			figSvg = sm.FigureSvg
		}
	}
	if pq != nil {
		idCopy := pq.ID
		pqIDOut = &idCopy
		if figSvg == nil {
			figSvg = pq.FigureSvg
		}
	} else if poolQ != nil && figSvg == nil {
		figSvg = poolQ.FigureSvg
	}

	pqStem, pqAnal, poolStem, poolAnal, dqStem := "", "", "", "", ""
	parts, opts, structOpts, optLayout, figKind, ansSrc := pickQuestionDisplayFields(pq, poolQ)
	suppressAI := false
	if pq != nil {
		pqStem = pq.StemLatex
		if isUnverifiedOrWarnedQuestion(pq.PoolStatus, pq.AnswerSource, pq.AnalysisLatex, pq.Parts) {
			suppressAI = true
		} else {
			pqAnal = pq.AnalysisLatex
		}
	}
	if poolQ != nil {
		poolStem = poolQ.StemLatex
		if isUnverifiedOrWarnedQuestion(poolQ.PoolStatus, poolQ.AnswerSource, poolQ.AnalysisLatex, poolQ.Parts) {
			suppressAI = true
		} else {
			poolAnal = poolQ.AnalysisLatex
		}
	}
	if (dq != nil && hasUnresolvedAnalysisTextWarning(dq.AnalysisLatex)) || hasUnresolvedAnalysisWarning(tmAnal, parts) {
		suppressAI = true
	}
	if suppressAI {
		tmAnal, pqAnal, poolAnal = "", "", ""
		parts = stripPartsUnverifiedAI(parts)
	}
	if dq != nil {
		dqStem = dq.StemLatex
	}
	stuWrong := qr.StudentAnswerLatex
	if stuWrong == "" && sm != nil && deref(sm.QuestionResultID) == qr.ID {
		stuWrong = sm.StudentWrongLatex
	}
	var pagePtr *int32
	if qr.Page >= 1 {
		p := qr.Page
		pagePtr = &p
	}
	bTitle := batch.Title
	if hasAsgn && asgn.Title != "" {
		bTitle = asgn.Title
	}

	return ClassStudentMistakeItem{
		QuestionResultID: qr.ID, QuestionID: strPtrOrNil(resQID), AttemptCount: attemptCnt,
		TeacherMistakeID: tmID, PaperQuestionID: pqIDOut,
		Title:      firstNonEmpty(tmTitle, smTitle, "第 "+qr.QuestionNo+" 题"),
		QuestionNo: qr.QuestionNo, Page: pagePtr, Verdict: qr.Verdict, ErrorTag: qr.ErrorTag,
		StemLatex:         firstNonEmpty(tmStem, pqStem, poolStem, dqStem, deref(qr.WrongExcerptLatex), smStem),
		StudentWrongLatex: stuWrong,
		AnalysisLatex:     firstNonEmpty(tmAnal, pqAnal, poolAnal),
		Comment:           qr.Comment, FigureSvg: figSvg, FigureMode: figMode,
		HasFigureImage: figURL != nil, FigureImageURL: figURL,
		Parts: parts, OptionsJson: opts, StructuredOptions: structOpts,
		OptionLayout: optLayout, FigureKind: figKind, AnswerSource: ansSrc,
		AnswerSliceURL: buildAnswerSliceURL(qr), BatchID: batch.ID, BatchTitle: bTitle,
		SubmissionID: sub.ID, Score: qr.Score, MaxScore: qr.MaxScore, CreatedAt: createdAt,
		Returned: returned, StudentCorrected: len(corrs) > 0 || stuMastered, StudentMastered: stuMastered,
		CorrectionCount: len(corrs), LatestCorrectionAt: latestAt, LatestCorrectionAnswer: latestAns,
		LatestCorrectionNote: latestNote, LatestCorrectionHasImage: hasCorrImg,
		LatestAiVerdict: aiVerdict, LatestAiSummary: aiSummary,
	}
}

func pickQuestionDisplayFields(
	pq *sqlcgen.ListPaperQuestionsLiteByIDsRow,
	pool *sqlcgen.ListPoolQuestionsLiteByIDsRow,
) (json.RawMessage, json.RawMessage, json.RawMessage, string, string, string) {
	parts, opts, structOpts := json.RawMessage("[]"), json.RawMessage("[]"), json.RawMessage("[]")
	optLayout, figKind, ansSrc := "auto", "none", "none"
	if pq != nil && hasNonEmptyArray(pq.Parts) {
		parts = nonEmptyJSONArray(pq.Parts)
	} else if pool != nil {
		parts = nonEmptyJSONArray(pool.Parts)
	}
	if pq != nil && hasNonEmptyArray(pq.OptionsJson) {
		opts = nonEmptyJSONArray(pq.OptionsJson)
	} else if pool != nil {
		opts = nonEmptyJSONArray(pool.OptionsJson)
	}
	if pq != nil && hasNonEmptyArray(pq.StructuredOptions) {
		structOpts = nonEmptyJSONArray(pq.StructuredOptions)
	} else if pool != nil {
		structOpts = nonEmptyJSONArray(pool.StructuredOptions)
	}
	if pq != nil && pq.OptionLayout != "" && pq.OptionLayout != "auto" {
		optLayout = pq.OptionLayout
	} else if pool != nil && pool.OptionLayout != "" {
		optLayout = pool.OptionLayout
	}
	if pq != nil && pq.FigureKind != "" && pq.FigureKind != "none" {
		figKind = pq.FigureKind
	} else if pool != nil && pool.FigureKind != "" {
		figKind = pool.FigureKind
	}
	if pq != nil && pq.AnswerSource != "" && pq.AnswerSource != "none" {
		ansSrc = pq.AnswerSource
	} else if pool != nil && pool.AnswerSource != "" {
		ansSrc = pool.AnswerSource
	}
	return parts, opts, structOpts, optLayout, figKind, ansSrc
}
