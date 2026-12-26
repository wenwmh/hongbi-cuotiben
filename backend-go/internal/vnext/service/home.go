package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/google/uuid"
)

func (s *Service) Assessments(ctx context.Context, actor Actor) (json.RawMessage, error) {
	var out json.RawMessage
	_, err := s.run(ctx, actor, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		return c.row(assessmentHome, c.Tenant, c.User).Scan(&out)
	})
	return out, err
}

const assessmentHome = `WITH owned AS (
 SELECT c.class_id,c.name FROM classes c JOIN authorization_scopes s
 ON s.tenant_id=c.tenant_id AND s.scope_id=c.class_id
 WHERE c.tenant_id=$1 AND s.owner_id=$2 AND c.archived_at IS NULL
), entries AS (
 SELECT a.assessment_id,coalesce(d.title,'未命名测评') title,a.category,a.term_id,t.code term_name,
 a.class_id,o.name class_name,d.created_at,
 (SELECT count(*) FROM decision_cards k WHERE k.tenant_id=$1 AND k.assessment_id=a.assessment_id
 AND k.state IN ('pending','deferred')) pending_decisions,
 (SELECT count(*) FROM assessment_participants p WHERE p.tenant_id=$1 AND p.assessment_id=a.assessment_id
 AND p.retired_at IS NULL AND p.current_attempt_id IS NOT NULL) submission_count
 FROM assessments a JOIN academic_terms t USING(tenant_id,term_id)
 LEFT JOIN assessment_details d USING(tenant_id,assessment_id)
 JOIN authorization_scopes s ON s.tenant_id=a.tenant_id AND s.scope_id=a.authorization_scope_id
 LEFT JOIN owned o ON o.class_id=a.class_id
 WHERE a.tenant_id=$1 AND a.owner_id=$2 AND s.owner_id=$2 AND (a.class_id IS NULL OR o.class_id IS NOT NULL)
)
SELECT jsonb_build_object(
 'assessments',(SELECT coalesce(jsonb_agg(e ORDER BY created_at DESC NULLS LAST,assessment_id),'[]') FROM entries e),
 'classes',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',class_id,'name',name) ORDER BY name,class_id),'[]') FROM owned),
 'terms',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',term_id,'name',code,'is_current',is_current)
 ORDER BY is_current DESC,starts_on DESC,term_id),'[]') FROM academic_terms WHERE tenant_id=$1 AND granularity='quarter'))`

func (c *command) quickStart(in *Assessment) error {
	if strings.TrimSpace(in.Title) == "" || (in.Category != "homework" && in.Category != "exit_ticket") || in.Scope != "" || len(in.Items) > 0 || in.Paper != nil {
		return ErrInvalid
	}
	if in.ID == "" {
		in.ID = uuid.NewString()
	}
	in.Scope = in.ClassID
	if in.Scope == "" {
		in.Scope = "offline:" + c.User
		if err := c.exec(`INSERT INTO authorization_scopes VALUES ($1,$2,'offline',$3) ON CONFLICT DO NOTHING`, c.Tenant, in.Scope, c.User); err != nil {
			return err
		}
	}
	in.Binding = "free"
	in.Delivery = "teacher_upload"
	in.Mode = "mastery_only"
	in.Items = []Item{{ID: "whole", Stem: in.Title, Leaves: []Leaf{{ID: "whole", Standard: "按整份作业完成情况判定"}}}}
	return nil
}
