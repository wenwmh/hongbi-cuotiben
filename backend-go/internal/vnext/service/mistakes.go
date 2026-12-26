package service

import (
	"context"
	"encoding/json"
	"strconv"

	"github.com/google/uuid"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type MistakeFilter struct {
	Term   string `json:"term_id"`
	Source string `json:"source"`
}

func (f MistakeFilter) valid() bool {
	return f.Source == "all" || f.Source == "homework" || f.Source == "exit_ticket"
}

// Use frozen revision identities for assembly: two editions of one question
// can carry different statements, diagrams and standards in the same quarter.
const mistakeSQL = `WITH actor_visible AS (
 SELECT * FROM visible_mistakes WHERE tenant_id=$1
 AND (CASE WHEN $2 THEN student_id=$3 ELSE owner_id=$3 END)
 AND ($4='' OR student_id=$4)
), target AS (
 SELECT display_name FROM actor_visible WHERE student_id=$4
 UNION
 SELECT u.display_name FROM users u JOIN memberships m USING(tenant_id,user_id)
 JOIN classes c USING(tenant_id,class_id)
 JOIN authorization_scopes a ON a.tenant_id=m.tenant_id AND a.scope_id=m.class_id AND a.kind='class'
 WHERE m.tenant_id=$1 AND m.user_id=$4 AND a.owner_id=$3 AND u.disabled_at IS NULL AND u.role='student'
 AND m.role='student' AND c.archived_at IS NULL AND m.valid_from<=statement_timestamp()
 AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())
), terms AS (
 SELECT term_id,code,is_current,starts_on FROM academic_terms t WHERE t.tenant_id=$1 AND granularity='quarter'
 AND EXISTS(SELECT FROM actor_visible v WHERE v.term_id=t.term_id)
), selected AS (
 SELECT coalesce(nullif($6,''),(SELECT term_id FROM terms ORDER BY is_current DESC,starts_on DESC,term_id LIMIT 1)) AS term
), filtered AS (
 SELECT * FROM actor_visible JOIN selected ON term_id=term WHERE $5='all' OR category=$5
), grouped AS (
 SELECT question_key,revision_id,free_stem,CASE WHEN $2 OR $4<>'' THEN mistake_id END mid,
 max(mastery) mastery,count(*) wrong,count(DISTINCT student_id) students,max(occurred_at) recent,
 array_agg(DISTINCT category ORDER BY category) sources
 FROM filtered GROUP BY 1,2,3,4
), people AS (
 SELECT student_id,display_name student_name,count(DISTINCT mistake_id) total_mistakes,
 count(DISTINCT mistake_id) FILTER(WHERE mastery='pending') pending_count,
 count(DISTINCT mistake_id) FILTER(WHERE mastery='practicing') practicing_count,
 count(DISTINCT mistake_id) FILTER(WHERE mastery='mastered') mastered_count
 FROM filtered GROUP BY student_id,display_name
), policy AS (
 SELECT coalesce(bool_and(show_answers),false) AND $2 AS reveal FROM filtered
), items AS (
 SELECT wrong,question_key,mid,
 coalesce(face,jsonb_build_object('stem',free_stem)) || jsonb_build_object(
 'primary_tag_name',coalesce(regexp_replace(t.path_snapshot[cardinality(t.path_snapshot)],'^[^:]*:',''),'未分类'),
 'term_id',term,'sources',sources,'wrong_count',wrong,'figures',coalesce(CASE WHEN $2 THEN student ELSE teacher END,'[]'))
 || CASE WHEN mid IS NULL THEN jsonb_build_object('wrong_student_count',students)
 ELSE jsonb_build_object('mistake_id',mid,'mastery_state',mastery,'last_wrong_at',recent) END
 || CASE WHEN NOT $2 THEN jsonb_build_object('question_id',question_key,'pending_review_count',coalesce(blocked,1))
 WHEN reveal THEN jsonb_build_object('answer',r.answer_latex,'analysis',r.analysis_latex) ELSE '{}' END AS item
 FROM grouped g CROSS JOIN selected CROSS JOIN policy
 LEFT JOIN question_revisions r ON r.tenant_id=$1 AND r.revision_id=g.revision_id
 LEFT JOIN question_faces f ON f.tenant_id=$1 AND f.revision_id=g.revision_id
 LEFT JOIN question_tags t ON t.tenant_id=$1 AND t.revision_id=g.revision_id AND t.is_primary
), payload AS (
 SELECT coalesce(jsonb_agg(item ORDER BY wrong DESC,question_key,mid),'[]') entries FROM items
)
SELECT jsonb_strip_nulls(jsonb_build_object('term_id',term,'terms',(SELECT coalesce(jsonb_agg(
 jsonb_build_object('id',term_id,'name',code,'is_current',is_current) ORDER BY starts_on DESC,term_id),'[]') FROM terms)))
 || CASE WHEN $2 THEN jsonb_build_object('student_name',(SELECT display_name FROM users WHERE tenant_id=$1 AND user_id=$3),
 'show_answers',reveal,'items',entries)
 WHEN $4<>'' THEN jsonb_build_object('student_id',$4,'student_name',(SELECT display_name FROM target),'mistakes',entries)
 ELSE jsonb_build_object('class_name','所授班级','class_mistakes',entries,
 'students',(SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY student_id),'[]') FROM people p)) END
 FROM selected CROSS JOIN payload CROSS JOIN policy
 WHERE $4='' OR (EXISTS(SELECT FROM target) AND EXISTS(SELECT FROM academic_terms
 WHERE tenant_id=$1 AND term_id=term AND granularity='quarter'))`

func (s *Service) Mistakes(ctx context.Context, a Actor, f MistakeFilter, student string, self bool) (json.RawMessage, error) {
	var out json.RawMessage
	_, err := s.run(ctx, a, func(c *command) error {
		if self != (c.role == "student") {
			return ErrForbidden
		}
		if !f.valid() || student != "" && f.Term == "" {
			return ErrInvalid
		}
		return c.row(mistakeSQL, a.Tenant, self, a.User, student, f.Source, f.Term).Scan(&out)
	})
	return out, err
}

type Mastery struct {
	State string `json:"mastery_state"`
}

func (s *Service) Mastery(ctx context.Context, a Actor, id string, in Mastery) (map[string]string, error) {
	_, err := s.run(ctx, a, func(c *command) error {
		if c.role != "student" {
			return ErrForbidden
		}
		return checkTag(c.tx.Exec(c, `INSERT INTO mistake_mastery
 SELECT DISTINCT tenant_id,mistake_id,$4::text FROM visible_mistakes WHERE tenant_id=$1 AND student_id=$2 AND mistake_id=$3
 ON CONFLICT(tenant_id,mistake_id) DO UPDATE SET state=excluded.state`, a.Tenant, a.User, id, in.State))
	})
	if err == ErrConflict {
		return nil, ErrForbidden
	}
	return map[string]string{"mistake_id": id, "mastery_state": in.State}, err
}

type Review struct {
	MistakeFilter
	Questions []string `json:"question_ids"`
}
type Personal struct {
	MistakeFilter
	Student  string   `json:"student_id"`
	Mistakes []string `json:"mistake_ids"`
}
type Assembly struct {
	Paper      string `json:"paper_id,omitempty"`
	Assessment string `json:"assessment_id,omitempty"`
	Title      string `json:"title"`
	Count      int    `json:"count"`
}

func (s *Service) ReviewPaper(ctx context.Context, a Actor, _ string, in Review) (Assembly, error) {
	return s.assemble(ctx, a, in.MistakeFilter, "", in.Questions)
}
func (s *Service) PersonalDrill(ctx context.Context, a Actor, _ string, in Personal) (Assembly, error) {
	if in.Student == "" {
		return Assembly{}, ErrInvalid
	}
	return s.assemble(ctx, a, in.MistakeFilter, in.Student, in.Mistakes)
}

func (s *Service) assemble(ctx context.Context, a Actor, f MistakeFilter, student string, ids []string) (Assembly, error) {
	var out Assembly
	_, err := s.run(ctx, a, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		if f.Term == "" || !f.valid() || len(ids) == 0 {
			return ErrInvalid
		}
		paper := Paper{ID: uuid.NewString(), Title: "共性错题复习"}
		if student != "" {
			paper.Title = "个人错题巩固"
		}
		var scope, name string
		used := map[string]bool{}
		for i, id := range ids {
			var rev, source string
			err := c.row(`SELECT m.revision_id,m.authorization_scope_id,m.display_name
 FROM visible_mistakes m JOIN question_faces f USING(tenant_id,revision_id)
 JOIN published_questions p USING(tenant_id,revision_id)
 JOIN questions q USING(tenant_id,question_id)
 WHERE m.tenant_id=$1 AND m.owner_id=$2 AND q.owner_id=$2 AND q.archived_at IS NULL
 AND m.term_id=$3 AND ($4='all' OR m.category=$4) AND blocked=0
 AND (($5='' AND m.question_key=$6) OR (m.student_id=$5 AND m.mistake_id=$6))
 ORDER BY m.authorization_scope_id LIMIT 1`, a.Tenant, a.User, f.Term, f.Source, student, id).Scan(&rev, &source, &name)
			if err != nil {
				return err
			}
			if used[rev] || (student != "" && i > 0 && scope != source) {
				return ErrInvalid
			}
			used[rev] = true
			scope = source
			paper.Slots = append(paper.Slots, Slot{ID: uuid.NewString(), Number: strconv.Itoa(i+1) + ".", Revision: rev})
		}
		if err := c.savePaper(paper); err != nil {
			return err
		}
		out = Assembly{Paper: paper.ID, Title: paper.Title, Count: len(ids)}
		if student == "" {
			return nil
		}
		out.Paper = ""
		out.Assessment = uuid.NewString()
		revision := c.out.ID
		kind, err := c.scope(scope)
		if err != nil {
			return err
		}
		delivery := "online_submit"
		if kind == "offline" {
			delivery = "teacher_upload"
		}
		if err = c.createAssessment(Assessment{ID: out.Assessment, Scope: scope, Term: f.Term, Category: "drill",
			Delivery: delivery, Mode: "mastery_only", Binding: "bound_paper", Paper: &revision}); err != nil {
			return err
		}
		if err = c.root(out.Assessment, false); err != nil {
			return err
		}
		participant := uuid.NewString()
		if err = c.q.AddParticipant(c, db.AddParticipantParams{TenantID: c.Tenant, AssessmentID: out.Assessment,
			ParticipantID: participant, StudentID: &student, Label: name}); err != nil {
			return err
		}
		return c.enroll(participant, student)
	})
	return out, err
}
