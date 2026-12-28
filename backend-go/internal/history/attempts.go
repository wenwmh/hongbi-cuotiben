package history

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5/pgxpool"
)

type Attempt struct {
	ResultID          string          `json:"questionResultId"`
	QuestionID        *string         `json:"questionId"`
	Version           string          `json:"questionVersion"`
	QuestionNo        string          `json:"questionNo"`
	BatchID           string          `json:"batchId"`
	BatchTitle        string          `json:"batchTitle"`
	ClassID           *string         `json:"classId"`
	AssignmentID      *string         `json:"assignmentId"`
	SubmissionID      string          `json:"submissionId"`
	AssessmentDate    *string         `json:"assessmentDate"`
	Source            *string         `json:"source"`
	Topics            []string        `json:"topics"`
	StudentAnswer     string          `json:"studentAnswerLatex"`
	Verdict           string          `json:"verdict"`
	Score             float64         `json:"score"`
	MaxScore          float64         `json:"maxScore"`
	TeacherOverridden bool            `json:"teacherOverridden"`
	RecheckStatus     *string         `json:"recheckStatus"`
	Decisions         json.RawMessage `json:"decisions"`

	snapshot           json.RawMessage
	HasCurrentQuestion bool `json:"-"`
	ShowAnswers        bool `json:"-"`
}

func (a Attempt) Key() string {
	if a.QuestionID == nil {
		return "result:" + a.ResultID
	}
	return *a.QuestionID + "\x00" + a.Version
}

const studentLinks = `
 SELECT DISTINCT m.id ref,rid FROM mistakes m
 CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(m.history_result_ids,'[]') ||
   jsonb_build_array(m.question_result_id)) AS h(rid)
 WHERE m.owner_id=$1 AND m.id=ANY($2::text[])`

const studentVisibility = `
 AND b.published AND (b.class_id IS NULL OR EXISTS (
  SELECT 1 FROM memberships mem WHERE mem.class_id=b.class_id AND mem.student_id=s.student_id))
 AND (a.id IS NULL OR (a.class_id=b.class_id AND a.owner_id=b.owner_id AND EXISTS (
  SELECT 1 FROM assignment_submissions x WHERE x.assignment_id=a.id AND x.student_id=s.student_id
  AND x.submission_id=s.id AND x.state='returned')))`

const attemptsSQL = `
 SELECT l.ref,r.id,r.question_id,coalesce(r.assessed_version,hongbi_question_revision(q),''),r.question_no,b.id,b.title,b.class_id,a.id,s.id,
 to_char(b.assessment_date,'YYYY-MM-DD'),
 coalesce(b.assessment_source,CASE WHEN a.id IS NOT NULL THEN 'homework' END),
 coalesce(r.assessed_topics,q.knowledge_points,'[]'),r.student_answer_latex,r.verdict,r.score,r.max_score,
 r.teacher_overridden,r.recheck_status,b.show_answers,
 -- Assignment snapshots are optional and have no revision key. Only use
 -- a unique question number in this assignment, never a positional guess.
 -- The authenticated figure endpoint indexes the original array, ignoring
 -- any stale index stored inside an entry.
 (SELECT a.question_snapshot -> (min(pos)-1)::int || jsonb_build_object('index', min(pos)-1)
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array'
     THEN a.question_snapshot ELSE '[]'::jsonb END) WITH ORDINALITY AS matched(entry,pos)
   WHERE nullif(btrim(normalize(entry->>'no', NFKC),' 第题.、'),'') =
         btrim(normalize(r.question_no, NFKC),' 第题.、')
   HAVING count(*)=1), q.id IS NOT NULL,
 coalesce((SELECT jsonb_agg(jsonb_build_object('at',e.version,'action',e.action,'verdict',e.verdict,'score',e.score)
 ORDER BY e.version) FROM result_review_events e WHERE e.result_id=r.id),'[]')
 FROM links l JOIN question_results r ON r.id=l.rid JOIN submissions s ON s.id=r.submission_id
 JOIN batches b ON b.id=s.batch_id LEFT JOIN assignments a ON a.batch_id=b.id
 LEFT JOIN questions q ON q.id=r.question_id AND q.owner_id=b.owner_id
 WHERE s.student_id=$1 AND s.status='done' AND r.status='ok' AND r.score<r.max_score
 AND r.recheck->>'status' IS DISTINCT FROM 'pending'
 AND ($3::text='' OR (b.assessment_date>=nullif($3,'')::date AND b.assessment_date<nullif($4,'')::date))
 AND ($5::text IN ('','all') OR coalesce(b.assessment_source,CASE WHEN a.id IS NOT NULL THEN 'homework' END)=$5)
 AND ($6::text='' OR coalesce(r.assessed_topics,q.knowledge_points,'[]') ? $6)`

func (f Filter) Student(ctx context.Context, pool *pgxpool.Pool, student string, ids []string) (map[string][]Attempt, error) {
	return f.load(ctx, pool, student, ids, studentLinks, studentVisibility)
}

// Class accepts result IDs from the authenticated teacher's roster query.
func (f Filter) Class(ctx context.Context, pool *pgxpool.Pool, student string, ids []string, owner, class string) (map[string][]Attempt, error) {
	return f.load(ctx, pool, student, ids, "SELECT rid AS ref,rid FROM unnest($2::text[]) AS h(rid)", " AND b.owner_id=$7 AND b.class_id=$8", owner, class)
}

func (f Filter) load(ctx context.Context, pool *pgxpool.Pool, student string, ids []string, links, visibility string, scope ...any) (map[string][]Attempt, error) {
	out := map[string][]Attempt{}
	if len(ids) == 0 {
		return out, nil
	}
	args := []any{student, ids, f.From, f.To, f.Source, f.Topic}
	rows, err := pool.Query(ctx, "WITH links AS ("+links+")"+attemptsSQL+visibility+" ORDER BY b.assessment_date DESC NULLS LAST,b.created_at DESC,r.id", append(args, scope...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var a Attempt
		var ref string
		if err := rows.Scan(
			&ref, &a.ResultID, &a.QuestionID, &a.Version, &a.QuestionNo, &a.BatchID, &a.BatchTitle,
			&a.ClassID, &a.AssignmentID, &a.SubmissionID, &a.AssessmentDate, &a.Source, &a.Topics,
			&a.StudentAnswer, &a.Verdict, &a.Score, &a.MaxScore, &a.TeacherOverridden,
			&a.RecheckStatus, &a.ShowAnswers, &a.snapshot, &a.HasCurrentQuestion, &a.Decisions,
		); err != nil {
			return nil, err
		}
		// Legacy JSONB null survives SQL COALESCE and decodes to a nil slice.
		if a.Topics == nil {
			a.Topics = []string{}
		}
		out[ref] = append(out[ref], a)
	}
	return out, rows.Err()
}
