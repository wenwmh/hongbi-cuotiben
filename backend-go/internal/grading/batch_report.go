package grading

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type reportBlocker struct {
	SubmissionID string  `json:"submissionId"`
	StudentID    *string `json:"studentId"`
	Label        string  `json:"label"`
	ResultID     string  `json:"resultId"`
	QuestionNo   string  `json:"questionNo"`
	State        string  `json:"reviewState"`
}
type reportGate struct {
	CanGenerate bool            `json:"canGenerate"`
	Blockers    []reportBlocker `json:"blockers"`
}
type reportStat struct {
	Topic            string  `json:"topic,omitempty"`
	QuestionNo       string  `json:"questionNo,omitempty"`
	ApplicableCount  int     `json:"applicableCount"`
	AffectedStudents int     `json:"affectedStudents"`
	ErrorCount       int     `json:"errorCount"`
	ErrorRate        float64 `json:"errorRate"`
	FullScoreRate    float64 `json:"fullScoreRate"`
	students         map[string]bool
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

// Legacy papers sometimes store the same number as "第18题", "18." or
// "１８". Strip presentation marks only after normalizing width and spacing.
// Keep delimiters inside the number so 18.1 cannot satisfy 18.
func reportQuestionNo(raw string) string {
	no := normalizeQuestionNo(raw)
	plain := strings.TrimRight(no, ".。、")
	plain = strings.TrimSuffix(strings.TrimPrefix(plain, "第"), "题")
	if plain == "" {
		return no
	}
	return plain
}

// One statement snapshot for the gate and all denominators. Only parent rows
// count, irrespective of the number of child steps. Each tag counts once.
const reportRowsSQL = `
SELECT s.id,s.student_id,coalesce(nullif(u.display_name,''),s.label),coalesce(r.id,''),coalesce(r.question_no,''),
 CASE WHEN s.status<>'done' THEN s.status
      WHEN r.id IS NULL THEN 'missing_result'
      WHEN r.status='regrading' THEN 'regrading'
      WHEN r.status<>'ok' OR r.score IS NULL OR r.review_hold IS NOT NULL OR r.verdict NOT IN ('correct','wrong','partial','blank') OR r.recheck->>'status'='pending'
        THEN coalesce(r.review_hold,'pending')
      ELSE 'resolved' END,
 coalesce(r.verdict,''),coalesce(r.score,0),coalesce(r.max_score,0),coalesce(r.assessed_topics,q.knowledge_points,'[]'::jsonb),false AS expected
FROM submissions s
LEFT JOIN users u ON u.id=s.student_id
LEFT JOIN question_results r ON r.submission_id=s.id
LEFT JOIN paper_items pi ON pi.id=coalesce(r.paper_item_id,r.paper_question_id) AND pi.owner_id=$2
LEFT JOIN questions q ON q.id=coalesce(r.question_id,pi.question_id) AND q.owner_id=$2
WHERE s.batch_id=$1
UNION ALL
SELECT s.id,s.student_id,coalesce(nullif(u.display_name,''),s.label),'',pi.no,'missing_result','',0,0,'[]'::jsonb,true
FROM submissions s JOIN batches b ON b.id=s.batch_id
LEFT JOIN users u ON u.id=s.student_id
JOIN paper_items pi ON pi.paper_id=b.paper_id AND pi.owner_id=b.owner_id
WHERE s.batch_id=$1 AND s.status='done' AND NOT EXISTS (
 SELECT 1 FROM question_results r WHERE r.submission_id=s.id
 AND coalesce(r.paper_item_id,r.paper_question_id)=pi.id)
ORDER BY 1,expected,5,4`

func (s *Service) buildReport(ctx context.Context, b sqlcgen.Batch) (batchReport, error) {
	out := batchReport{Gate: reportGate{Blockers: []reportBlocker{}}, Questions: []*reportStat{}, Topics: []*reportStat{}}
	rows, err := s.pool.Query(ctx, reportRowsSQL, b.ID, b.OwnerID)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	questions, topics := map[string]*reportStat{}, map[string]*reportStat{}
	// Actual results precede unmatched paper slots within each submission.
	// Never let another student's answer suppress a missing slot.
	var submission string
	numbers := map[string]bool{}
	for rows.Next() {
		var item reportBlocker
		var verdict string
		var score, maxScore float64
		var expected bool
		var tags []string
		if err := rows.Scan(&item.SubmissionID, &item.StudentID, &item.Label, &item.ResultID, &item.QuestionNo, &item.State, &verdict, &score, &maxScore, &tags, &expected); err != nil {
			return out, err
		}
		if item.SubmissionID != submission {
			submission = item.SubmissionID
			clear(numbers)
		}
		no := reportQuestionNo(item.QuestionNo)
		if expected && numbers[no] {
			continue
		}
		if !expected && item.ResultID != "" {
			numbers[no] = true
		}
		if item.State != "resolved" {
			out.Gate.Blockers = append(out.Gate.Blockers, item)
			continue
		}
		student := "submission:" + item.SubmissionID
		if item.StudentID != nil {
			student = *item.StudentID
		}
		if questions[no] == nil {
			questions[no] = &reportStat{QuestionNo: item.QuestionNo}
		}
		missed := missedQuestion(verdict, score, maxScore)
		questions[no].add(student, missed)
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
	if err := rows.Err(); err != nil {
		return out, err
	}
	if len(questions) == 0 && len(out.Gate.Blockers) == 0 {
		out.Gate.Blockers = append(out.Gate.Blockers, reportBlocker{State: "empty"})
	}
	out.Gate.CanGenerate = len(out.Gate.Blockers) == 0
	if !out.Gate.CanGenerate {
		return out, nil
	}
	for _, q := range questions {
		out.Questions = append(out.Questions, q)
	}
	for _, t := range topics {
		out.Topics = append(out.Topics, t)
	}
	sort.Slice(out.Questions, func(i, j int) bool {
		return naturalQuestionCompare(out.Questions[i].QuestionNo, out.Questions[j].QuestionNo) < 0
	})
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
