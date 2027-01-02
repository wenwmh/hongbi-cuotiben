package history

import (
	"context"
	"encoding/json"
	"strings"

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
	releasedSolution   json.RawMessage
	hasSnapshot        bool
	sameVersion        bool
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
 SELECT DISTINCT m.id ref,rid,m.question_result_id current_id,m.paper_question_id slot_id FROM mistakes m
 CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(m.history_result_ids,'[]') ||
   jsonb_build_array(m.question_result_id)) AS h(rid)
 WHERE m.owner_id=$1 AND m.id=ANY($2::text[])`

// StudentVisibilitySQL requires aliases b (batch), s (submission) and a (optional assignment).
const StudentVisibilitySQL = `
 AND b.published AND (b.class_id IS NULL OR EXISTS (
  SELECT 1 FROM memberships mem WHERE mem.class_id=b.class_id AND mem.student_id=s.student_id))
 AND (a.id IS NULL OR (a.class_id=b.class_id AND a.owner_id=b.owner_id AND EXISTS (
  SELECT 1 FROM assignment_submissions x WHERE x.assignment_id=a.id AND x.student_id=s.student_id
  AND x.submission_id=s.id AND x.state='returned')))`

const nonPlaceholderQuestionNoSQL = `btrim(regexp_replace(regexp_replace(btrim(translate(regexp_replace(normalize(coalesce(r.question_no,''), NFKC), '\s+', '', 'g'), '、。．', '...'), '.'), '^第', ''), '题$', ''), '.') !~* '^($|(未识别|未知|不明|无法识别|无题号|未标|待定|待确认|none|null|unknown|n/?a|\?+)(题号?|题)?$|.*(未识别题号|未知题号|无法识别题号|题号不明|无题号))'`

// ConfirmedMistakeSQL uses r (result) and s (submission). For unscored work
// the verdict alone distinguishes a missed question from a mastered one.
const ConfirmedMistakeSQL = `s.status='done' AND r.status='ok'
 AND r.verdict IN ('wrong','partial','blank') AND r.score IS NOT NULL
 AND (r.score<r.max_score OR (r.max_score=0 AND r.score=0))
 AND r.recheck->>'status' IS DISTINCT FROM 'pending' AND r.review_hold IS NULL
 AND COALESCE(CASE WHEN jsonb_typeof(s.grading_anomalies)='array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END, 0) = 0
 AND ` + nonPlaceholderQuestionNoSQL

const effectiveSourceSQL = `COALESCE(b.assessment_source, CASE WHEN b.title ~ '(出门考|出门测|出口测|随堂测)' THEN 'exit_ticket' WHEN b.title ~ '(期中|期末|月考|统考|模拟考|阶段测)' THEN 'exam' ELSE 'homework' END)`

const attemptsSQL = `
 SELECT l.ref,r.id,r.question_id,coalesce(r.assessed_version,hongbi_question_revision(q),''),r.question_no,b.id,b.title,b.class_id,a.id,s.id,
 to_char(b.assessment_date,'YYYY-MM-DD'),
 ` + effectiveSourceSQL + `,
 coalesce(r.assessed_topics,q.knowledge_points,'[]'),r.student_answer_latex,r.verdict,r.score,r.max_score,
 r.teacher_overridden,r.recheck_status,b.show_answers,
 -- Assignment snapshots match uniquely by frozen paperItemId first, then by
 -- orderIndex + normalized questionNo, falling back to bare questionNo only
 -- for legacy snapshots that carry no paperItemId entries.
 COALESCE(
  (SELECT a.question_snapshot -> (min(pos)-1)::int || jsonb_build_object('index', min(pos)-1)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array'
      THEN a.question_snapshot ELSE '[]'::jsonb END) WITH ORDINALITY AS matched(entry,pos)
    WHERE nullif(coalesce(l.slot_id,r.paper_question_id,r.paper_item_id),'') IS NOT NULL
      AND entry->>'paperItemId' = nullif(coalesce(l.slot_id,r.paper_question_id,r.paper_item_id),'')
    HAVING count(*)=1),
  (SELECT a.question_snapshot -> (min(pos)-1)::int || jsonb_build_object('index', min(pos)-1)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array'
      THEN a.question_snapshot ELSE '[]'::jsonb END) WITH ORDINALITY AS matched(entry,pos)
    WHERE pi.order_index IS NOT NULL
      AND jsonb_typeof(entry->'orderIndex')='number'
      AND (entry->>'orderIndex') ~ '^-?[0-9]+$'
      AND (entry->>'orderIndex')::int = pi.order_index
      AND (
        nullif(btrim(normalize(entry->>'no', NFKC),' 第题.、'),'') = btrim(normalize(r.question_no, NFKC),' 第题.、')
        OR nullif(btrim(normalize(entry->>'no', NFKC),' 第题.、'),'') = btrim(normalize(pi.no, NFKC),' 第题.、')
      )
    HAVING count(*)=1),
  (SELECT a.question_snapshot -> (min(pos)-1)::int || jsonb_build_object('index', min(pos)-1)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array'
      THEN a.question_snapshot ELSE '[]'::jsonb END) WITH ORDINALITY AS matched(entry,pos)
    WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array'
        THEN a.question_snapshot ELSE '[]'::jsonb END) AS s(e)
      WHERE nullif(s.e->>'paperItemId','') IS NOT NULL
    )
      AND nullif(btrim(normalize(entry->>'no', NFKC),' 第题.、'),'') =
          btrim(normalize(r.question_no, NFKC),' 第题.、')
    HAVING count(*)=1)
 ), q.id IS NOT NULL, a.question_snapshot IS NOT NULL,
 r.assessed_version IS NOT NULL AND q.id IS NOT NULL AND r.assessed_version = hongbi_question_revision(q),
 -- Read solutions in the same statement as the revision check. Only the
 -- canonical returned attempt may supply feedback to a frozen body.
 CASE WHEN b.show_answers AND l.current_id=r.id AND a.question_snapshot IS NOT NULL AND q.id IS NOT NULL
 THEN jsonb_build_object('poolStatus',q.pool_status,'answerLatex',q.answer_latex,'analysisLatex',q.analysis_latex,
   'answerSource',q.answer_source,'rubric',coalesce(CASE WHEN pi.question_id=q.id THEN pi.rubric_override END,q.rubric),
   'stemLatex',q.stem_latex,'optionsJson',q.options_json,'structuredOptions',q.structured_options,
   'parts',hongbi_apply_part_scores_override(q.parts,CASE WHEN pi.question_id=q.id THEN pi.part_scores_override END)) END,
 coalesce((SELECT jsonb_agg(jsonb_build_object('at',e.version,'action',e.action,'verdict',e.verdict,'score',e.score)
 ORDER BY e.version) FROM result_review_events e WHERE e.result_id=r.id),'[]')
 FROM links l JOIN question_results r ON r.id=l.rid JOIN submissions s ON s.id=r.submission_id
 JOIN batches b ON b.id=s.batch_id LEFT JOIN assignments a ON a.batch_id=b.id
 LEFT JOIN questions q ON q.id=r.question_id AND q.owner_id=b.owner_id
 LEFT JOIN paper_items pi ON pi.id=coalesce(l.slot_id,r.paper_question_id,r.paper_item_id)
   AND pi.owner_id=b.owner_id AND (q.id IS NULL OR pi.question_id=q.id)
 WHERE s.student_id=$1 AND ` + ConfirmedMistakeSQL + `
 AND ($3::text='' OR (b.assessment_date>=nullif($3,'')::date AND b.assessment_date<nullif($4,'')::date))
 AND ($5::text IN ('','all') OR ($5::text='daily' AND ` + effectiveSourceSQL + ` IN ('homework','exit_ticket')) OR ` + effectiveSourceSQL + `=$5)
 AND ($6::text='' OR coalesce(r.assessed_topics,q.knowledge_points,'[]') ? $6)`

func (f Filter) Student(ctx context.Context, pool *pgxpool.Pool, student string, ids []string) (map[string][]Attempt, error) {
	return f.load(ctx, pool, student, ids, studentLinks, StudentVisibilitySQL)
}

// StudentWithFallback distinguishes personal notes and retained copies after
// class withdrawal from stale links to unresolved results. The latter must
// never reappear via an unfiltered list or worksheet export.
func (f Filter) StudentWithFallback(ctx context.Context, pool *pgxpool.Pool, student string, ids []string) (map[string][]Attempt, map[string]bool, error) {
	attempts, err := f.Student(ctx, pool, student, ids)
	if err != nil || f.RequiresAttempt() {
		return attempts, nil, err
	}
	var missing []string
	for _, id := range ids {
		if len(attempts[id]) == 0 {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 {
		return attempts, nil, nil
	}
	rows, err := pool.Query(ctx, `WITH links AS (`+studentLinks+`)
		SELECT DISTINCT l.ref FROM links l
		WHERE NOT EXISTS (
			SELECT 1 FROM links h JOIN question_results r ON r.id=h.rid
			JOIN submissions s ON s.id=r.submission_id
			WHERE h.ref=l.ref AND (s.student_id IS DISTINCT FROM $1 OR NOT (`+ConfirmedMistakeSQL+`))
		)`, student, missing)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	fallback := make(map[string]bool)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, nil, err
		}
		fallback[id] = true
	}
	return attempts, fallback, rows.Err()
}

// Class accepts result IDs from the authenticated teacher's roster query.
func (f Filter) Class(ctx context.Context, pool *pgxpool.Pool, student string, ids []string, owner, class string) (map[string][]Attempt, error) {
	return f.load(ctx, pool, student, ids, "SELECT rid AS ref,rid,NULL::text current_id,NULL::text slot_id FROM unnest($2::text[]) AS h(rid)", " AND b.owner_id=$7 AND b.class_id=$8", owner, class)
}

func (f Filter) load(ctx context.Context, pool *pgxpool.Pool, student string, ids []string, links, visibility string, scope ...any) (map[string][]Attempt, error) {
	out := map[string][]Attempt{}
	if len(ids) == 0 {
		return out, nil
	}
	args := []any{student, ids, f.From, f.To, f.Source, f.Topic}
	querySQL := attemptsSQL
	if f.IncludeUndated {
		querySQL = strings.Replace(
			attemptsSQL,
			"($3::text='' OR (",
			"($3::text='' OR b.assessment_date IS NULL OR (",
			1,
		)
	}
	rows, err := pool.Query(ctx, "WITH links AS ("+links+")"+querySQL+visibility+" ORDER BY b.assessment_date DESC NULLS LAST,b.created_at DESC,r.id", append(args, scope...)...)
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
			&a.RecheckStatus, &a.ShowAnswers, &a.snapshot, &a.HasCurrentQuestion,
			&a.hasSnapshot, &a.sameVersion, &a.releasedSolution, &a.Decisions,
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
