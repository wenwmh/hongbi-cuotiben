package grader

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

type studentBudgetAwareBridge interface {
	HandlesStudentAIBudget() bool
}

type studentAuxBillingBridge interface {
	RecordStudentAuxUsage(studentID, billingOwnerID string, meta agent.AIMeta)
}

type studentBillingKey struct {
	svc       *Service
	studentID string
}

type studentBillingEntry struct {
	id             uint64
	model          string
	billingOwnerID string
	expiresAt      time.Time
}

var (
	studentBillingMu      sync.Mutex
	studentBillingSeq     uint64
	studentBillingPending = make(map[studentBillingKey][]studentBillingEntry)
)

func recordStudentBillingEntry(ctx context.Context, s *Service, studentID, model, billingOwnerID string) {
	if s == nil || strings.TrimSpace(studentID) == "" || strings.TrimSpace(billingOwnerID) == "" {
		return
	}
	now := s.now()
	key := studentBillingKey{svc: s, studentID: studentID}
	studentBillingMu.Lock()
	studentBillingSeq++
	id := studentBillingSeq
	pruned := pruneExpiredBillingEntries(studentBillingPending[key], now)
	studentBillingPending[key] = append(pruned, studentBillingEntry{id: id, model: model, billingOwnerID: billingOwnerID, expiresAt: now.Add(10 * time.Minute)})
	studentBillingMu.Unlock()
	if ctx != nil && ctx.Done() != nil {
		context.AfterFunc(ctx, func() { removeStudentBillingEntry(key, id) })
	}
}

func removeStudentBillingEntry(key studentBillingKey, id uint64) {
	studentBillingMu.Lock()
	defer studentBillingMu.Unlock()
	entries := studentBillingPending[key]
	for i := range entries {
		if entries[i].id == id {
			entries = append(entries[:i], entries[i+1:]...)
			break
		}
	}
	if len(entries) == 0 {
		delete(studentBillingPending, key)
	} else {
		studentBillingPending[key] = entries
	}
}

func takeStudentBillingOwner(s *Service, studentID, model string) string {
	if s == nil || strings.TrimSpace(studentID) == "" {
		return studentID
	}
	key := studentBillingKey{svc: s, studentID: studentID}
	studentBillingMu.Lock()
	defer studentBillingMu.Unlock()
	entries := pruneExpiredBillingEntries(studentBillingPending[key], s.now())
	if len(entries) == 0 {
		delete(studentBillingPending, key)
		return studentID
	}
	pickIdx := 0
	if model != "" {
		for i, e := range entries {
			if e.model == model {
				pickIdx = i
				break
			}
		}
	}
	owner := entries[pickIdx].billingOwnerID
	entries = append(entries[:pickIdx], entries[pickIdx+1:]...)
	if len(entries) == 0 {
		delete(studentBillingPending, key)
	} else {
		studentBillingPending[key] = entries
	}
	return owner
}

func pruneExpiredBillingEntries(entries []studentBillingEntry, now time.Time) []studentBillingEntry {
	out := entries[:0]
	for _, e := range entries {
		if now.Before(e.expiresAt) {
			out = append(out, e)
		}
	}
	return out
}

func bridgeHandlesStudentAIBudget(b Bridge) bool {
	if aware, ok := b.(studentBudgetAwareBridge); ok {
		return aware.HandlesStudentAIBudget()
	}
	return false
}

func (s *Service) recordStudentAIUsageIfNeeded(studentID string, meta agent.AIMeta) {
	s.recordStudentAIUsageWithBilling(studentID, takeStudentBillingOwner(s, studentID, meta.Model), meta)
}

func (s *Service) recordStudentAIUsageWithBilling(studentID, billingOwnerID string, meta agent.AIMeta) {
	if strings.TrimSpace(billingOwnerID) == "" {
		billingOwnerID = studentID
	}
	if meta.CallID == "" {
		meta.CallID = uuid.NewString()
	}
	handlesBudget := bridgeHandlesStudentAIBudget(s.bridge)
	if sb, ok := s.bridge.(studentAuxBillingBridge); ok {
		sb.RecordStudentAuxUsage(studentID, billingOwnerID, meta)
		if handlesBudget || s.pool == nil {
			return
		}
	} else {
		s.bridge.RecordAuxUsage(billingOwnerID, meta)
		if handlesBudget {
			if billingOwnerID != studentID && s.pool != nil {
				s.recordStudentQuotaTokensAndCost(studentID, meta)
			}
			return
		}
		if s.pool == nil {
			return
		}
	}
	PersistAuxUsageEvent(context.Background(), s.pool, billingOwnerID, "student", meta)
	s.recordStudentQuotaTokensAndCost(studentID, meta)
}

func (s *Service) recordStudentQuotaTokensAndCost(studentID string, meta agent.AIMeta) {
	tokens := max(int64(0), meta.InputTokens+meta.OutputTokens)
	cost := max(0.0, meta.CostUsd)
	if s.pool == nil || strings.TrimSpace(studentID) == "" || (tokens == 0 && cost == 0) {
		return
	}
	utcNow := s.now().UTC()
	windowDate := utcNow.Format("2006-01-02")
	_, _ = s.pool.Exec(context.Background(), `
		INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, total_tokens, estimated_cost_usd, updated_at)
		VALUES ('global:student', $2::date, 0, $3, $4, $5), ($1, $2::date, 0, $3, $4, $5)
		ON CONFLICT (scope_key, window_date) DO UPDATE SET
			total_tokens = ai_usage_quotas.total_tokens + EXCLUDED.total_tokens,
			estimated_cost_usd = ai_usage_quotas.estimated_cost_usd + EXCLUDED.estimated_cost_usd,
			updated_at = EXCLUDED.updated_at`,
		"user:"+studentID, windowDate, tokens, cost, utcNow)
}

// PersistAuxUsageEvent durably records an auxiliary LLM call into ai_usage_events idempotently by call_id.
func PersistAuxUsageEvent(ctx context.Context, pool *pgxpool.Pool, ownerID, stage string, meta agent.AIMeta) {
	if pool == nil || strings.TrimSpace(ownerID) == "" {
		return
	}
	callID := strings.TrimSpace(meta.CallID)
	if callID == "" {
		callID = uuid.NewString()
	}
	if stage == "" {
		stage = "helper"
	}
	cCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = pool.Exec(cCtx, `
		INSERT INTO ai_usage_events
			(call_id, owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd)
		SELECT $1::text, id, CASE WHEN role='student' THEN 'student' ELSE $3::text END, $4::text, $5::bigint, $6::bigint, $7::bigint, NULLIF($8::float8, 0)
		FROM users WHERE id = $2::text
		ON CONFLICT (call_id) DO NOTHING`,
		callID, ownerID, stage, meta.Model,
		max(int64(0), meta.InputTokens),
		max(int64(0), min(meta.InputTokens, meta.CachedInputTokens)),
		max(int64(0), meta.OutputTokens),
		max(0.0, meta.CostUsd),
	)
}
