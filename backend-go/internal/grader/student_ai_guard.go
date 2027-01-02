package grader

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

// resolveStudentModelConfig prefers the teacher owning the student's mistake/batch or enrolled classes
// and tracks the resolved billingOwnerID for subsequent recordStudentAIUsageIfNeeded attribution.
func (s *Service) resolveStudentModelConfig(ctx context.Context, studentID string, m *mistakeDBRow) (*agent.ModelConfig, error) {
	cfg, billingOwnerID, err := s.resolveStudentModelConfigWithBilling(ctx, studentID, m)
	if err == nil && cfg != nil {
		recordStudentBillingEntry(ctx, s, studentID, cfg.Model, billingOwnerID)
	}
	return cfg, err
}

// resolveStudentModelConfigWithBilling returns billingOwnerID=tid when hitting teacher tid's private
// provider key, or studentID when falling back to global shared providers.
func (s *Service) resolveStudentModelConfigWithBilling(ctx context.Context, studentID string, m *mistakeDBRow) (*agent.ModelConfig, string, error) {
	var teacherIDs []string
	seen := make(map[string]bool)
	addTeacher := func(id string) {
		id = strings.TrimSpace(id)
		if id != "" && id != studentID && !seen[id] {
			seen[id] = true
			teacherIDs = append(teacherIDs, id)
		}
	}
	if s.pool != nil {
		if m != nil {
			if m.QuestionResultID != nil && *m.QuestionResultID != "" {
				var bOwner string
				if err := s.pool.QueryRow(ctx, `
					SELECT b.owner_id
					FROM question_results r
					JOIN submissions sub ON sub.id = r.submission_id
					JOIN batches b ON b.id = sub.batch_id
					JOIN users u ON u.id = b.owner_id
					WHERE r.id = $1 AND sub.student_id = $2 AND NOT u.disabled
					  AND EXISTS (SELECT 1 FROM memberships mem JOIN classes c ON c.id = mem.class_id WHERE mem.student_id = $2 AND c.owner_id = b.owner_id)`,
					*m.QuestionResultID, studentID).Scan(&bOwner); err == nil {
					addTeacher(bOwner)
				}
			}
			if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
				var pqOwner string
				if err := s.pool.QueryRow(ctx, `
					SELECT pi.owner_id
					FROM paper_items pi
					JOIN users u ON u.id = pi.owner_id
					WHERE pi.id = $1 AND NOT u.disabled
					  AND EXISTS (SELECT 1 FROM memberships mem JOIN classes c ON c.id = mem.class_id WHERE mem.student_id = $2 AND c.owner_id = pi.owner_id)`,
					*m.PaperQuestionID, studentID).Scan(&pqOwner); err == nil {
					addTeacher(pqOwner)
				}
			}
			if m.QuestionID != nil && *m.QuestionID != "" {
				var qOwner string
				if err := s.pool.QueryRow(ctx, `
					SELECT q.owner_id
					FROM questions q
					JOIN users u ON u.id = q.owner_id
					WHERE q.id = $1 AND NOT u.disabled
					  AND EXISTS (SELECT 1 FROM memberships mem JOIN classes c ON c.id = mem.class_id WHERE mem.student_id = $2 AND c.owner_id = q.owner_id)`,
					*m.QuestionID, studentID).Scan(&qOwner); err == nil {
					addTeacher(qOwner)
				}
			}
		}
		if rows, err := s.pool.Query(ctx, `SELECT c.owner_id FROM memberships mem JOIN classes c ON c.id = mem.class_id JOIN users u ON u.id = c.owner_id WHERE mem.student_id = $1 AND NOT u.disabled GROUP BY c.owner_id ORDER BY c.owner_id COLLATE "C" ASC`, studentID); err == nil {
			for rows.Next() {
				var tid string
				if rows.Scan(&tid) == nil {
					addTeacher(tid)
				}
			}
			rows.Close()
		}
	}
	for _, tid := range teacherIDs {
		cfg, err := ResolveModelConfig(ctx, s.q, s.box, tid, "", "helper", false)
		if (err != nil || cfg == nil) && s.pool != nil {
			var firstProvID string
			if qErr := s.pool.QueryRow(ctx, `SELECT id FROM providers WHERE owner_id = $1 ORDER BY created_at ASC, id COLLATE "C" ASC LIMIT 1`, tid).Scan(&firstProvID); qErr == nil && firstProvID != "" {
				cfg, err = ResolveModelConfig(ctx, s.q, s.box, tid, firstProvID, "helper", false)
			}
		}
		if err == nil && cfg != nil {
			billingOwnerID := studentID
			if p, pErr := s.q.GetProviderByID(ctx, cfg.ProviderID); pErr == nil && !p.Shared && p.OwnerID == tid {
				billingOwnerID = tid
			}
			return cfg, billingOwnerID, nil
		}
	}
	cfg, err := ResolveModelConfig(ctx, s.q, s.box, studentID, "", "helper", true)
	return cfg, studentID, err
}

func envPositiveInt(key string, def int) int {
	if raw := strings.TrimSpace(os.Getenv(key)); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			return n
		}
	}
	return def
}

func envPositiveFloat(key string, def float64) float64 {
	if raw := strings.TrimSpace(os.Getenv(key)); raw != "" {
		if f, err := strconv.ParseFloat(raw, 64); err == nil && f > 0 && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f
		}
	}
	return def
}

func (s *Service) enforceStudentAIBudgetIfNeeded(ctx context.Context, studentID string) error {
	if bridgeHandlesStudentAIBudget(s.bridge) || s.pool == nil {
		return nil
	}
	dailyCalls := envPositiveInt("STUDENT_AI_DAILY_LIMIT", envPositiveInt("STUDENT_AI_DAILY_REQUEST_LIMIT", 40))
	dailyCost := envPositiveFloat("STUDENT_AI_DAILY_BUDGET_USD", 1.00)
	globalCalls := envPositiveInt("STUDENT_AI_GLOBAL_DAILY_LIMIT", envPositiveInt("STUDENT_AI_GLOBAL_DAILY_REQUEST_LIMIT", 2000))
	globalCost := envPositiveFloat("STUDENT_AI_GLOBAL_DAILY_BUDGET_USD", 10.00)
	unenrolledCalls := envPositiveInt("STUDENT_AI_UNENROLLED_DAILY_LIMIT", envPositiveInt("STUDENT_AI_UNENROLLED_DAILY_REQUEST_LIMIT", 5))
	unenrolledCost := envPositiveFloat("STUDENT_AI_UNENROLLED_DAILY_BUDGET_USD", 0.15)
	allowUnenrolled := true
	if raw := strings.ToLower(strings.TrimSpace(os.Getenv("STUDENT_AI_UNENROLLED_ENABLED"))); raw == "false" || raw == "0" || raw == "no" || raw == "off" {
		allowUnenrolled = false
	}

	var enrolled bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships m JOIN classes c ON c.id = m.class_id JOIN users t ON t.id = c.owner_id
			WHERE m.student_id = $1 AND NOT t.disabled
		)`, studentID).Scan(&enrolled); err != nil {
		return err
	}
	if !enrolled && !allowUnenrolled {
		return errForbidden("当前仅向已加入班级的学生开放共享 AI 辅助，请先加入班级后再试（错题查看与手动订正不受影响）")
	}
	userMaxReqs, userMaxUSD := dailyCalls, dailyCost
	if !enrolled {
		userMaxReqs, userMaxUSD = unenrolledCalls, unenrolledCost
	}

	utcNow := s.now().UTC()
	windowDate := utcNow.Format("2006-01-02")
	nextMidnight := time.Date(utcNow.Year(), utcNow.Month(), utcNow.Day()+1, 0, 0, 0, 0, time.UTC)
	retryAfter := max(60, int(math.Ceil(nextMidnight.Sub(utcNow).Seconds())))

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var gCnt int
	if err := tx.QueryRow(ctx, `
		INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
		VALUES ('global:student', $1::date, 1, $2)
		ON CONFLICT (scope_key, window_date) DO UPDATE
		  SET request_count = ai_usage_quotas.request_count + 1, updated_at = EXCLUDED.updated_at
		WHERE ai_usage_quotas.request_count < $3 AND ai_usage_quotas.estimated_cost_usd < $4
		RETURNING request_count`, windowDate, utcNow, globalCalls, globalCost,
	).Scan(&gCnt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errTooMany("今日共享 AI 辅助总预算已达上限，请明日再试（错题查看与手动订正不受影响）", retryAfter)
		}
		return err
	}
	var uCnt int
	if err := tx.QueryRow(ctx, `
		INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
		VALUES ($1, $2::date, 1, $3)
		ON CONFLICT (scope_key, window_date) DO UPDATE
		  SET request_count = ai_usage_quotas.request_count + 1, updated_at = EXCLUDED.updated_at
		WHERE ai_usage_quotas.request_count < $4 AND ai_usage_quotas.estimated_cost_usd < $5
		RETURNING request_count`, "user:"+studentID, windowDate, utcNow, userMaxReqs, userMaxUSD,
	).Scan(&uCnt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errTooMany("今日个人 AI 辅助额度已达上限，请明日再试（错题查看与手动订正不受影响）", retryAfter)
		}
		return err
	}
	return tx.Commit(ctx)
}

func (s *Service) loadMistakeSecretAnswers(ctx context.Context, studentID string, m mistakeDBRow) []string {
	secrets, _, _ := s.loadMistakeAnswerMeta(ctx, studentID, m)
	return secrets
}

func (s *Service) loadMistakeAnswerMeta(ctx context.Context, studentID string, m mistakeDBRow) ([]string, string, bool) {
	if s.pool == nil {
		return nil, "", false
	}
	var secrets []string
	var kind string
	var hasRubric, hasRubricOverride bool
	addSecret := func(raw string) {
		if tr := strings.TrimSpace(raw); tr != "" {
			secrets = append(secrets, tr)
		}
	}
	var lookupQID string
	if m.QuestionID != nil && *m.QuestionID != "" {
		lookupQID = *m.QuestionID
	}
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		var qID, qNo, piKind string
		var draft, piRubric []byte
		if err := s.pool.QueryRow(ctx, `
			SELECT COALESCE(r.question_id, pi.question_id, ''), r.question_no, b.draft_standard, COALESCE(pq.kind, ''), pi.rubric_override
			FROM question_results r JOIN submissions sub ON sub.id = r.submission_id AND sub.student_id = $2
			JOIN batches b ON b.id = sub.batch_id LEFT JOIN paper_items pi ON pi.id = COALESCE(r.paper_question_id, r.paper_item_id) LEFT JOIN questions pq ON pq.id = pi.question_id
			WHERE r.id = $1`, *m.QuestionResultID, studentID,
		).Scan(&qID, &qNo, &draft, &piKind, &piRubric); err == nil {
			if lookupQID == "" {
				lookupQID = qID
			}
			if kind == "" && piKind != "" {
				kind = strings.TrimSpace(piKind)
			}
			if len(piRubric) > 0 {
				hasRubricOverride = true
				hasRubric = hasNonEmptyJSONArr(piRubric)
			}
			if ds := ParseDraftStandard(draft); ds != nil && qNo != "" {
				normNo := NormalizeQuestionNo(qNo)
				for _, dq := range ds.Questions {
					if NormalizeQuestionNo(dq.No) == normNo {
						addSecret(dq.AnswerLatex)
						if kind == "" {
							kind = strings.TrimSpace(dq.Kind)
						}
						if !hasRubricOverride && len(dq.Rubric) > 0 {
							hasRubric = true
						}
					}
				}
			}
		}
	}
	if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
		var pqQID, piKind string
		var piRubric []byte
		if err := s.pool.QueryRow(ctx, `SELECT COALESCE(pi.question_id, ''), COALESCE(pq.kind, ''), pi.rubric_override FROM paper_items pi LEFT JOIN questions pq ON pq.id = pi.question_id WHERE pi.id = $1`, *m.PaperQuestionID).Scan(&pqQID, &piKind, &piRubric); err == nil {
			if lookupQID == "" {
				lookupQID = pqQID
			}
			if kind == "" && piKind != "" {
				kind = strings.TrimSpace(piKind)
			}
			if !hasRubricOverride && len(piRubric) > 0 {
				hasRubricOverride = true
				hasRubric = hasNonEmptyJSONArr(piRubric)
			}
		}
	}
	if lookupQID != "" {
		var ans, qKind string
		var rawParts, qRubric []byte
		if err := s.pool.QueryRow(ctx, `SELECT answer_latex, parts, COALESCE(kind, ''), COALESCE(rubric, '[]'::jsonb) FROM questions WHERE id = $1`, lookupQID).Scan(&ans, &rawParts, &qKind, &qRubric); err == nil && !db.IsNotFound(err) {
			addSecret(ans)
			if kind == "" && qKind != "" {
				kind = strings.TrimSpace(qKind)
			}
			if !hasRubricOverride && hasNonEmptyJSONArr(qRubric) {
				hasRubric = true
			}
			var parts []struct {
				AnswerLatex string `json:"answerLatex"`
			}
			if json.Unmarshal(rawParts, &parts) == nil {
				for _, pt := range parts {
					addSecret(pt.AnswerLatex)
				}
			}
		}
	}
	return secrets, kind, hasRubric
}
