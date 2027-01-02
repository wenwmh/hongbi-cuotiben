package classroom

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

func (s *Service) resolveStudentHintModelWithBilling(
	ctx context.Context,
	studentID string,
	m sqlcgen.GetMistakeLiteByIDRow,
) (*agent.ModelConfig, string, error) {
	s.hookMu.RLock()
	override := s.hintAskOverride
	eng := s.engine
	box := s.box
	s.hookMu.RUnlock()

	openProvider := func(id, api, baseURL, model, thinking, encKey, ownerRole string, inCost, outCost float64) (*agent.ModelConfig, bool) {
		plainKey := "stub-key"
		if box != nil {
			opened, oErr := box.Open(encKey, id)
			if oErr != nil {
				return nil, false
			}
			plainKey = opened
		} else if override == nil {
			return nil, false
		}
		if override == nil && eng == nil {
			return nil, false
		}
		return &agent.ModelConfig{
			ProviderID: id,
			Model:      model,
			API:        api,
			BaseURL:    baseURL,
			APIKey:     plainKey,
			Admin:      ownerRole == "admin",
			InputCost:  inCost,
			OutputCost: outCost,
			Thinking:   thinking,
		}, true
	}

	var teacherIDs []string
	seenTeacher := make(map[string]bool)
	addTeacher := func(tid string) {
		tid = strings.TrimSpace(tid)
		if tid != "" && tid != studentID && !seenTeacher[tid] {
			seenTeacher[tid] = true
			teacherIDs = append(teacherIDs, tid)
		}
	}

	var rawHist []byte
	var mPQID *string
	_ = s.pool.QueryRow(ctx,
		`SELECT COALESCE(history_result_ids, '[]'::jsonb), paper_question_id FROM mistakes WHERE id = $1 AND owner_id = $2`,
		m.ID, studentID,
	).Scan(&rawHist, &mPQID)

	var resCands []string
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		resCands = append(resCands, *m.QuestionResultID)
	}
	var histIDs []string
	_ = json.Unmarshal(rawHist, &histIDs)
	for i := len(histIDs) - 1; i >= 0; i-- {
		if h := strings.TrimSpace(histIDs[i]); h != "" {
			resCands = append(resCands, h)
		}
	}
	for _, rid := range resCands {
		var bOwner string
		if err := s.pool.QueryRow(ctx, `
			SELECT b.owner_id
			FROM question_results r
			JOIN submissions sub ON sub.id = r.submission_id
			JOIN batches b ON b.id = sub.batch_id
			JOIN users u ON u.id = b.owner_id
			WHERE r.id = $1 AND sub.student_id = $2 AND NOT u.disabled
			  AND EXISTS (
			    SELECT 1 FROM memberships mem
			    JOIN classes c ON c.id = mem.class_id
			    WHERE mem.student_id = $2 AND c.owner_id = b.owner_id
			  )`,
			rid, studentID,
		).Scan(&bOwner); err == nil {
			addTeacher(bOwner)
		}
	}
	if mPQID != nil && *mPQID != "" {
		var pqOwner string
		if err := s.pool.QueryRow(ctx, `
			SELECT pi.owner_id FROM paper_items pi JOIN users u ON u.id = pi.owner_id
			WHERE pi.id = $1 AND NOT u.disabled
			  AND EXISTS (
			    SELECT 1 FROM memberships mem
			    JOIN classes c ON c.id = mem.class_id
			    WHERE mem.student_id = $2 AND c.owner_id = pi.owner_id
			  )`, *mPQID, studentID,
		).Scan(&pqOwner); err == nil {
			addTeacher(pqOwner)
		}
	}
	if m.QuestionID != nil && *m.QuestionID != "" {
		var qOwner string
		if err := s.pool.QueryRow(ctx, `
			SELECT q.owner_id FROM questions q JOIN users u ON u.id = q.owner_id
			WHERE q.id = $1 AND NOT u.disabled
			  AND EXISTS (
			    SELECT 1 FROM memberships mem
			    JOIN classes c ON c.id = mem.class_id
			    WHERE mem.student_id = $2 AND c.owner_id = q.owner_id
			  )`, *m.QuestionID, studentID,
		).Scan(&qOwner); err == nil {
			addTeacher(qOwner)
		}
	}
	if rows, err := s.pool.Query(ctx, `
		SELECT c.owner_id
		FROM memberships mem
		JOIN classes c ON c.id = mem.class_id
		JOIN users u ON u.id = c.owner_id
		WHERE mem.student_id = $1 AND NOT u.disabled
		GROUP BY c.owner_id
		ORDER BY c.owner_id COLLATE "C" ASC`, studentID,
	); err == nil {
		for rows.Next() {
			var tid string
			if rows.Scan(&tid) == nil {
				addTeacher(tid)
			}
		}
		rows.Close()
	}

	for _, tid := range teacherIDs {
		var rawPrefs []byte
		if err := s.pool.QueryRow(ctx, `SELECT prefs FROM users WHERE id = $1 AND NOT disabled`, tid).Scan(&rawPrefs); err != nil {
			continue
		}
		prefs := parseUserPrefs(rawPrefs)
		var candPIDs []string
		seenPID := make(map[string]bool)
		addPID := func(pid string) {
			pid = strings.TrimSpace(pid)
			if pid != "" && !seenPID[pid] {
				seenPID[pid] = true
				candPIDs = append(candPIDs, pid)
			}
		}
		addPID(prefs.HelperProviderID)
		addPID(prefs.ProviderID)
		if pRows, pErr := s.pool.Query(ctx,
			`SELECT id FROM providers WHERE owner_id = $1 ORDER BY created_at ASC, id COLLATE "C" ASC`, tid,
		); pErr == nil {
			for pRows.Next() {
				var pid string
				if pRows.Scan(&pid) == nil {
					addPID(pid)
				}
			}
			pRows.Close()
		}
		for _, pid := range candPIDs {
			var id, provOwnerID, api, baseURL, model, thinking, encKey, ownerRole string
			var shared bool
			var inCost, outCost float64
			if err := s.pool.QueryRow(ctx, `
				SELECT p.id, p.owner_id, p.shared, p.api, p.base_url, p.model, p.thinking, p.encrypted_key, p.input_cost, p.output_cost, u.role
				FROM providers p
				JOIN users u ON u.id = p.owner_id
				WHERE p.id = $1 AND (p.owner_id = $2 OR p.shared = true) AND NOT u.disabled`,
				pid, tid,
			).Scan(&id, &provOwnerID, &shared, &api, &baseURL, &model, &thinking, &encKey, &inCost, &outCost, &ownerRole); err != nil {
				continue
			}
			cfg, ok := openProvider(id, api, baseURL, model, thinking, encKey, ownerRole, inCost, outCost)
			if !ok {
				continue
			}
			billingOwnerID := studentID
			if !shared && provOwnerID == tid {
				billingOwnerID = tid
			}
			return cfg, billingOwnerID, nil
		}
	}

	rows, err := s.pool.Query(ctx, `
		SELECT p.id, p.api, p.base_url, p.model, p.thinking, p.encrypted_key, p.input_cost, p.output_cost, u.role
		FROM providers p
		JOIN users u ON u.id = p.owner_id
		WHERE (p.shared = true OR p.owner_id = $1) AND NOT u.disabled
		ORDER BY (p.owner_id = $1) DESC, p.created_at ASC, p.id COLLATE "C" ASC`,
		studentID,
	)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	for rows.Next() {
		var id, api, baseURL, model, thinking, encKey, ownerRole string
		var inCost, outCost float64
		if sErr := rows.Scan(&id, &api, &baseURL, &model, &thinking, &encKey, &inCost, &outCost, &ownerRole); sErr != nil {
			return nil, "", sErr
		}
		if cfg, ok := openProvider(id, api, baseURL, model, thinking, encKey, ownerRole, inCost, outCost); ok {
			return cfg, studentID, nil
		}
	}
	return nil, "", errServiceUnavailable("当前暂无可用的共享 AI 辅导引擎，请稍后再试或联系老师配置")
}

func (s *Service) recordStudentAuxUsage(billingOwnerID string, meta agent.AIMeta) {
	billingOwnerID = strings.TrimSpace(billingOwnerID)
	if billingOwnerID == "" {
		return
	}
	if strings.TrimSpace(meta.CallID) == "" {
		meta.CallID = uuid.NewString()
	}
	s.hookMu.RLock()
	fn := s.recordAuxUsage
	s.hookMu.RUnlock()
	if fn != nil {
		fn(billingOwnerID, meta)
		return
	}
	if s.pool == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = s.pool.Exec(ctx, `
		INSERT INTO ai_usage_events
			(call_id, owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd)
		SELECT $1, id, 'student', $3, $4, $5, $6, NULLIF($7::float8, 0)
		FROM users WHERE id = $2
		ON CONFLICT (call_id) DO NOTHING`,
		meta.CallID, billingOwnerID, meta.Model,
		max(int64(0), meta.InputTokens),
		max(int64(0), min(meta.InputTokens, meta.CachedInputTokens)),
		max(int64(0), meta.OutputTokens),
		max(0.0, meta.CostUsd),
	)
}
