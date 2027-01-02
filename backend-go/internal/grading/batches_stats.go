package grading

import (
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

type batchStatSample struct {
	ResultID           string          `json:"resultId"`
	SubmissionID       string          `json:"submissionId"`
	Label              string          `json:"label"`
	Score              *float64        `json:"score"`
	MaxScore           float64         `json:"maxScore"`
	Verdict            string          `json:"verdict"`
	Status             string          `json:"status"`
	Settled            bool            `json:"settled"`
	TeacherOverridden  bool            `json:"teacherOverridden"`
	UpdatedAt          string          `json:"updatedAt"`
	StudentAnswerLatex string          `json:"studentAnswerLatex"`
	Comment            string          `json:"comment"`
	Page               int             `json:"page"`
	AnchorY            *float64        `json:"anchorY"`
	ErrorTag           *string         `json:"errorTag"`
	StudentSteps       []string        `json:"studentSteps"`
	StepScores         []StepScoreItem `json:"stepScores"`
	SelectedOption     *string         `json:"selectedOption"`
	PartResults        json.RawMessage `json:"partResults"`
	AnswerRegions      []AnswerRegion  `json:"answerRegions"`
	AnswerSliceURL     *string         `json:"answerSliceUrl"`
}

type batchStepStat struct {
	Step     string  `json:"step"`
	AvgScore float64 `json:"avgScore"`
	MaxScore float64 `json:"maxScore"`
	LossRate float64 `json:"lossRate"`
	Count    int     `json:"count"`
}

type batchQuestionStatView struct {
	FullScoreRate         *float64          `json:"fullScoreRate"`
	AffectedStudents      int               `json:"affectedStudents"`
	ApplicableCount       int               `json:"applicableCount"`
	QuestionNo            string            `json:"questionNo"`
	PaperQuestionID       *string           `json:"paperQuestionId"`
	Count                 int               `json:"count"`
	WrongCount            int               `json:"wrongCount"`
	AverageScore          *float64          `json:"averageScore"`
	MaxScore              *float64          `json:"maxScore"`
	ErrorRate             float64           `json:"errorRate"`
	ErrorTagCounts        map[string]int    `json:"errorTagCounts"`
	OverriddenCount       int               `json:"overriddenCount"`
	OverriddenTargetCount int               `json:"overriddenTargetCount"`
	CalibratableCount     int               `json:"calibratableCount"`
	StemLatex             string            `json:"stemLatex"`
	ReferenceAnswerLatex  string            `json:"referenceAnswerLatex"`
	FigureSVG             *string           `json:"figureSvg"`
	StepStats             []batchStepStat   `json:"stepStats"`
	Samples               []batchStatSample `json:"samples"`
}

func missedQuestion(verdict string, score, maxScore float64) bool {
	if maxScore == 0 {
		return verdict != "correct"
	}
	return score < maxScore
}

func settledResult(qr sqlcgen.QuestionResult) bool {
	if qr.Status != "ok" || qr.Score == nil || qno.IsPlaceholderQuestionNo(qr.QuestionNo) {
		return false
	}
	if qr.Verdict != "correct" && qr.Verdict != "partial" && qr.Verdict != "wrong" && qr.Verdict != "blank" {
		return false
	}
	if isNullJSON(qr.Recheck) {
		return true
	}
	var rc struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(qr.Recheck, &rc) == nil && rc.Status != "pending"
}

func (s *Service) handleBatchStats(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, bid)
	if err != nil {
		return err
	}

	pqByID := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow)
	if b.PaperID != nil {
		if pqs, pErr := s.q.ListPaperQuestionsByPaperID(r.Context(), *b.PaperID); pErr == nil {
			for _, pq := range pqs {
				pqByID[pq.ID] = pq
			}
		}
	}
	draftByNo := make(map[string]DraftStandardQuestion)
	if ds := parseDraftStandard(b.DraftStandard); ds != nil {
		for _, dq := range ds.Questions {
			draftByNo[normalizeQuestionNo(dq.No)] = dq
		}
	}

	doneSubs, err := s.q.ListSubmissionsByBatchIDAndStatus(r.Context(), sqlcgen.ListSubmissionsByBatchIDAndStatusParams{
		BatchID: b.ID, Status: "done",
	})
	if err != nil {
		return err
	}
	if err := s.applyStudentNames(r.Context(), doneSubs); err != nil {
		return err
	}
	subIDs := make([]string, 0, len(doneSubs))
	for _, sub := range doneSubs {
		subIDs = append(subIDs, sub.ID)
	}
	var allResults []sqlcgen.QuestionResult
	heldIDs, anomalySubs := make(map[string]bool), make(map[string]bool)
	if len(subIDs) > 0 {
		raw, err := s.q.ListQuestionResultsBySubmissionIDs(r.Context(), subIDs)
		if err != nil {
			return err
		}
		allResults, err = withHistoricalIDsTx(r.Context(), s.q, raw)
		if err != nil {
			return err
		}
		if heldIDs, err = s.listHeldResultIDs(r.Context(), subIDs); err != nil {
			return err
		}
		if anomalySubs, err = listAnomalySubIDs(r.Context(), s.pool, subIDs); err != nil {
			return err
		}
	}
	resBySub := make(map[string][]sqlcgen.QuestionResult, len(doneSubs))
	for _, qr := range allResults {
		resBySub[qr.SubmissionID] = append(resBySub[qr.SubmissionID], qr)
	}

	type stepBucket struct {
		step        string
		scoreSum    float64
		maxScoreSum float64
		count       int
	}
	type statAcc struct {
		settled               reportStat
		questionNo            string
		slotID                *string
		questionID            *string
		count                 int
		scoredSettled         int
		scoredSum             float64
		scoredSettledMaxSum   float64
		scoredAll             int
		scoredAllMaxSum       float64
		firstWrongExcerpt     string
		errorTagCounts        map[string]int
		stepOrder             []string
		stepBuckets           map[string]*stepBucket
		overriddenCount       int
		overriddenTargetCount int
		calibratableCount     int
		samples               []batchStatSample
	}

	rowsMap := make(map[string]*statAcc)
	for _, sub := range doneSubs {
		for _, qr := range resBySub[sub.ID] {
			slotID := qr.PaperQuestionID
			if slotID == nil {
				slotID = qr.PaperItemID
			}
			effQID := qr.QuestionID
			if effQID == nil && slotID != nil {
				if pq, ok := pqByID[*slotID]; ok && pq.QuestionID != "" {
					qCopy := pq.QuestionID
					effQID = &qCopy
				}
			}
			k1 := reportQuestionNo(qr.QuestionNo)
			if slotID != nil {
				k1 = *slotID
			}
			key := k1 + "\x00" + derefStr(effQID)
			v, ok := rowsMap[key]
			if !ok {
				v = &statAcc{
					questionNo:     qr.QuestionNo,
					slotID:         slotID,
					questionID:     effQID,
					errorTagCounts: make(map[string]int),
					stepBuckets:    make(map[string]*stepBucket),
				}
				rowsMap[key] = v
			}
			v.count++
			settled := settledResultWithHold(qr, heldIDs)
			sampleSettled := sub.Status == "done" && !anomalySubs[sub.ID] && settled
			if settled {
				student := "submission:" + sub.ID
				if sub.StudentID != nil {
					student = *sub.StudentID
				}
				missed := missedQuestion(qr.Verdict, *qr.Score, qr.MaxScore)
				v.settled.add(student, missed)
				if missed && qr.ErrorTag != nil && *qr.ErrorTag != "" {
					v.errorTagCounts[*qr.ErrorTag]++
				}
			}
			if qr.MaxScore > 0 {
				v.scoredAll++
				v.scoredAllMaxSum += qr.MaxScore
			}
			if v.firstWrongExcerpt == "" && qr.WrongExcerptLatex != nil && strings.TrimSpace(*qr.WrongExcerptLatex) != "" {
				v.firstWrongExcerpt = strings.TrimSpace(*qr.WrongExcerptLatex)
			}
			if qr.TeacherOverridden {
				if settled {
					v.overriddenCount++
				}
				if qr.Status != "regrading" {
					v.overriddenTargetCount++
				}
			} else if qr.Status != "regrading" {
				v.calibratableCount++
			}
			if settled {
				if qr.MaxScore > 0 {
					v.scoredSettled++
					v.scoredSum += *qr.Score
					v.scoredSettledMaxSum += qr.MaxScore
				}
				if !qr.StepScoresOverridden {
					for _, st := range parseStepScores(qr.StepScores) {
						sk := "step:" + strings.TrimSpace(st.Step)
						if st.StepID != "" {
							sk = "id:" + st.StepID
						}
						bk, exists := v.stepBuckets[sk]
						if !exists {
							bk = &stepBucket{step: st.Step}
							v.stepBuckets[sk] = bk
							v.stepOrder = append(v.stepOrder, sk)
						}
						bk.scoreSum += st.Score
						bk.maxScoreSum += st.MaxScore
						bk.count++
					}
				}
			}
			v.samples = append(v.samples, batchStatSample{
				ResultID:           qr.ID,
				SubmissionID:       sub.ID,
				Label:              sub.Label,
				Score:              qr.Score,
				MaxScore:           qr.MaxScore,
				Verdict:            qr.Verdict,
				Status:             qr.Status,
				Settled:            sampleSettled,
				TeacherOverridden:  qr.TeacherOverridden,
				UpdatedAt:          formatTime(qr.UpdatedAt),
				StudentAnswerLatex: qr.StudentAnswerLatex,
				Comment:            qr.Comment,
				Page:               int(qr.Page),
				AnchorY:            qr.AnchorY,
				ErrorTag:           qr.ErrorTag,
				StudentSteps:       parseStringSlice(qr.StudentSteps),
				StepScores:         parseStepScores(qr.StepScores),
				SelectedOption:     qr.SelectedOption,
				PartResults:        rawJSONOrEmptyArray(qr.PartResults),
				AnswerRegions:      parseAnswerRegions(qr.AnswerRegions),
				AnswerSliceURL:     buildAnswerSliceURL(qr),
			})
		}
	}

	var missingQIDs []string
	for _, v := range rowsMap {
		if v.questionID != nil && *v.questionID != "" {
			if v.slotID == nil || pqByID[*v.slotID].QuestionID != *v.questionID {
				missingQIDs = append(missingQIDs, *v.questionID)
			}
		}
	}
	origByID := make(map[string]sqlcgen.ListQuestionsByIDsAndOwnerRow)
	if len(missingQIDs) > 0 {
		if qs, qErr := s.q.ListQuestionsByIDsAndOwner(r.Context(), sqlcgen.ListQuestionsByIDsAndOwnerParams{
			Column1: missingQIDs, OwnerID: b.OwnerID,
		}); qErr == nil {
			for _, q := range qs {
				origByID[q.ID] = q
			}
		}
	}

	list := make([]*statAcc, 0, len(rowsMap))
	for _, v := range rowsMap {
		list = append(list, v)
	}
	sort.Slice(list, func(i, j int) bool {
		return naturalQuestionCompare(list[i].questionNo, list[j].questionNo) < 0
	})

	out := make([]batchQuestionStatView, 0, len(list))
	for _, v := range list {
		var matchedPQ *sqlcgen.ListPaperQuestionsByPaperIDRow
		if v.slotID != nil {
			if sl, ok := pqByID[*v.slotID]; ok {
				if v.questionID == nil || sl.QuestionID == *v.questionID {
					matchedPQ = &sl
				}
			}
		}
		var stem, refAns string
		var figSVG *string
		var pqID *string
		var draftStem string
		if matchedPQ != nil {
			id := matchedPQ.ID
			pqID = &id
			stem = strings.TrimSpace(matchedPQ.StemLatex)
			if !isUnverifiedAIQuestion(matchedPQ.PoolStatus, matchedPQ.AnswerSource) &&
				!hasUnverifiedAnalysisWarning(matchedPQ.AnalysisLatex, matchedPQ.Parts) {
				refAns = strings.TrimSpace(matchedPQ.AnswerLatex)
			}
			figSVG = matchedPQ.FigureSvg
		} else if v.questionID != nil {
			if orig, ok := origByID[*v.questionID]; ok {
				stem = strings.TrimSpace(orig.StemLatex)
				if !isUnverifiedAIQuestion(orig.PoolStatus, orig.AnswerSource) &&
					!hasUnverifiedAnalysisWarning(orig.AnalysisLatex, orig.Parts) {
					refAns = strings.TrimSpace(orig.AnswerLatex)
				}
				figSVG = orig.FigureSvg
			}
		} else if v.slotID == nil {
			if dq, ok := draftByNo[normalizeQuestionNo(v.questionNo)]; ok {
				draftStem = strings.TrimSpace(dq.StemLatex)
			}
		}
		if stem == "" {
			stem = v.firstWrongExcerpt
		}
		if stem == "" {
			stem = draftStem
		}
		var avgScore, maxScore *float64
		if v.settled.ApplicableCount > 0 {
			if v.scoredSettled > 0 && v.scoredSettled*2 >= v.settled.ApplicableCount {
				a := v.scoredSum / float64(v.scoredSettled)
				m := v.scoredSettledMaxSum / float64(v.scoredSettled)
				avgScore, maxScore = &a, &m
			} else {
				zero := 0.0
				avgScore, maxScore = &zero, &zero
			}
		} else if v.count > 0 {
			if v.scoredAll > 0 && v.scoredAll*2 >= v.count {
				m := v.scoredAllMaxSum / float64(v.scoredAll)
				maxScore = &m
			} else {
				zero := 0.0
				maxScore = &zero
			}
		}
		stepStats := make([]batchStepStat, 0, len(v.stepOrder))
		for _, sk := range v.stepOrder {
			bk := v.stepBuckets[sk]
			loss := 0.0
			if bk.maxScoreSum > 0 {
				loss = math.Max(0, math.Min(1, 1-bk.scoreSum/bk.maxScoreSum))
				loss = math.Round(loss*1000) / 1000
			}
			stepStats = append(stepStats, batchStepStat{
				Step:     bk.step,
				AvgScore: round2(bk.scoreSum / float64(bk.count)),
				MaxScore: round2(bk.maxScoreSum / float64(bk.count)),
				LossRate: loss,
				Count:    bk.count,
			})
		}
		sort.Slice(v.samples, func(i, j int) bool {
			ai := 1
			if v.samples[i].TeacherOverridden && v.samples[i].Status == "ok" && v.samples[i].Score != nil {
				ai = 0
			}
			aj := 1
			if v.samples[j].TeacherOverridden && v.samples[j].Status == "ok" && v.samples[j].Score != nil {
				aj = 0
			}
			if ai != aj {
				return ai < aj
			}
			if v.samples[i].UpdatedAt != v.samples[j].UpdatedAt {
				return v.samples[i].UpdatedAt > v.samples[j].UpdatedAt
			}
			return v.samples[i].ResultID < v.samples[j].ResultID
		})
		if len(v.samples) > 500 {
			v.samples = v.samples[:500]
		}
		var full *float64
		if v.settled.ApplicableCount > 0 {
			full = &v.settled.FullScoreRate
		}
		out = append(out, batchQuestionStatView{
			FullScoreRate: full, AffectedStudents: v.settled.AffectedStudents, ApplicableCount: v.settled.ApplicableCount,
			QuestionNo:            v.questionNo,
			PaperQuestionID:       pqID,
			Count:                 v.count,
			WrongCount:            v.settled.ErrorCount,
			AverageScore:          avgScore,
			MaxScore:              maxScore,
			ErrorRate:             v.settled.ErrorRate,
			ErrorTagCounts:        v.errorTagCounts,
			OverriddenCount:       v.overriddenCount,
			OverriddenTargetCount: v.overriddenTargetCount,
			CalibratableCount:     v.calibratableCount,
			StemLatex:             stem,
			ReferenceAnswerLatex:  refAns,
			FigureSVG:             figSVG,
			StepStats:             stepStats,
			Samples:               v.samples,
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}
