package grading

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func itoaInt(n int) string { return strconv.Itoa(n) }

type reportGate = grader.ReportGate

func reportQuestionNo(raw string) string { return grader.ReportQuestionNo(raw) }

type reportStat struct {
	Topic            string  `json:"topic,omitempty"`
	QuestionNo       string  `json:"questionNo,omitempty"`
	ApplicableCount  int     `json:"applicableCount"`
	AffectedStudents int     `json:"affectedStudents"`
	ErrorCount       int     `json:"errorCount"`
	ErrorRate        float64 `json:"errorRate"`
	FullScoreRate    float64 `json:"fullScoreRate"`
	students         map[string]bool
	hasSlot          bool
	slotOrder        int32
}
type batchReport struct {
	Gate      reportGate    `json:"reportGate"`
	Questions []*reportStat `json:"questions"`
	Topics    []*reportStat `json:"topics"`
}

func (m *reportStat) add(student string, miss bool) {
	m.ApplicableCount++
	if miss {
		m.ErrorCount++
		if m.students == nil {
			m.students = make(map[string]bool)
		}
		m.students[student] = true
		m.AffectedStudents = len(m.students)
	}
	m.ErrorRate = float64(m.ErrorCount) / float64(m.ApplicableCount)
	m.FullScoreRate = float64(m.ApplicableCount-m.ErrorCount) / float64(m.ApplicableCount)
}

func (s *Service) buildReport(ctx context.Context, b sqlcgen.Batch) (batchReport, error) {
	rows, gate, err := grader.ReadReportRows(ctx, s.pool, b.ID, b.OwnerID)
	out := batchReport{Gate: gate, Questions: []*reportStat{}, Topics: []*reportStat{}}
	if err != nil || !gate.CanGenerate {
		return out, err
	}
	questions, topics := map[string]*reportStat{}, map[string]*reportStat{}
	for _, row := range rows {
		item, no := row.ReportBlocker, row.NormalizedNo
		qKey := no
		hasSlot := row.SlotID != ""
		if hasSlot {
			qKey = "slot:" + row.SlotID
		}
		verdict, score, maxScore, tags := row.Verdict, row.Score, row.MaxScore, row.Tags
		student := "submission:" + item.SubmissionID
		if item.StudentID != nil {
			student = *item.StudentID
		}
		if questions[qKey] == nil {
			questions[qKey] = &reportStat{QuestionNo: item.QuestionNo, hasSlot: hasSlot, slotOrder: row.SlotOrder}
		} else if row.SlotOrder < questions[qKey].slotOrder {
			questions[qKey].slotOrder = row.SlotOrder
		}
		missed := missedQuestion(verdict, score, maxScore)
		questions[qKey].add(student, missed)
		seen := map[string]bool{}
		for _, tag := range tags {
			tag = strings.TrimSpace(tag)
			if tag == "" || seen[tag] {
				continue
			}
			seen[tag] = true
			if topics[tag] == nil {
				topics[tag] = &reportStat{Topic: tag}
			}
			topics[tag].add(student, missed)
		}
	}
	for _, q := range questions {
		out.Questions = append(out.Questions, q)
	}
	for _, t := range topics {
		out.Topics = append(out.Topics, t)
	}
	sort.Slice(out.Questions, func(i, j int) bool {
		if out.Questions[i].hasSlot && out.Questions[j].hasSlot && out.Questions[i].slotOrder != out.Questions[j].slotOrder {
			return out.Questions[i].slotOrder < out.Questions[j].slotOrder
		}
		if cmp := naturalQuestionCompare(out.Questions[i].QuestionNo, out.Questions[j].QuestionNo); cmp != 0 {
			return cmp < 0
		}
		return out.Questions[i].slotOrder < out.Questions[j].slotOrder
	})
	// Disambiguate multi-module duplicate bare question numbers in display labels while keeping unique numbers untouched.
	noCounts := make(map[string]int, len(out.Questions))
	for _, q := range out.Questions {
		noCounts[reportQuestionNo(q.QuestionNo)]++
	}
	noSeen := make(map[string]int, len(out.Questions))
	for _, q := range out.Questions {
		nk := reportQuestionNo(q.QuestionNo)
		noSeen[nk]++
		if noCounts[nk] > 1 && noSeen[nk] > 1 {
			q.QuestionNo = "M" + itoaInt(noSeen[nk]) + "-" + q.QuestionNo
		}
	}
	sort.Slice(out.Topics, func(i, j int) bool {
		a, b := out.Topics[i], out.Topics[j]
		if a.ErrorRate != b.ErrorRate {
			return a.ErrorRate > b.ErrorRate
		}
		if a.AffectedStudents != b.AffectedStudents {
			return a.AffectedStudents > b.AffectedStudents
		}
		if a.ApplicableCount != b.ApplicableCount {
			return a.ApplicableCount > b.ApplicableCount
		}
		return a.Topic < b.Topic
	})
	return out, nil
}

func (s *Service) handleReport(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	b, err := s.readBatch(r.Context(), actor, id)
	if err != nil {
		return err
	}
	report, err := s.buildReport(r.Context(), b)
	if err != nil {
		return err
	}
	status := http.StatusOK
	if !report.Gate.CanGenerate {
		status = http.StatusConflict
	}
	w.Header().Set("Cache-Control", "no-store")
	s.bridge.WriteJSON(w, status, report)
	return nil
}
