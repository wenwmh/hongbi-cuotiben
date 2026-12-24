package classroom

import (
	"context"
	"errors"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const (
	globalStudentQuotaScope = "global:student"
	userStudentQuotaPrefix  = "user:"
)

// StudentAIBudgetConfig configures persistent PG16 daily request and USD budget guardrails
// for students accessing shared AI models (#107).
type StudentAIBudgetConfig struct {
	GlobalDailyRequests     int
	GlobalDailyBudgetUSD    float64
	StudentDailyRequests    int
	StudentDailyBudgetUSD   float64
	UnenrolledEnabled       bool
	UnenrolledDailyRequests int
	UnenrolledDailyUSD      float64
}

// DefaultStudentAIBudgetConfig returns safe production defaults when env overrides are absent.
func DefaultStudentAIBudgetConfig() StudentAIBudgetConfig {
	return StudentAIBudgetConfig{
		GlobalDailyRequests:     2000,
		GlobalDailyBudgetUSD:    10.0,
		StudentDailyRequests:    40,
		StudentDailyBudgetUSD:   1.0,
		UnenrolledEnabled:       true,
		UnenrolledDailyRequests: 5,
		UnenrolledDailyUSD:      0.15,
	}
}

// LoadStudentAIBudgetConfigFromEnv parses student AI budget thresholds from process env vars.
func LoadStudentAIBudgetConfigFromEnv() StudentAIBudgetConfig {
	return LoadStudentAIBudgetConfig(os.LookupEnv)
}

// LoadStudentAIBudgetConfig parses student AI budget thresholds from a custom env lookup.
func LoadStudentAIBudgetConfig(lookup func(string) (string, bool)) StudentAIBudgetConfig {
	cfg := DefaultStudentAIBudgetConfig()
	if lookup == nil {
		return cfg
	}
	getInt := func(key string, def int) int {
		raw, ok := lookup(key)
		if !ok || strings.TrimSpace(raw) == "" {
			return def
		}
		v, err := strconv.Atoi(strings.TrimSpace(raw))
		if err != nil || v < 0 {
			return def
		}
		return v
	}
	getFloat := func(key string, def float64) float64 {
		raw, ok := lookup(key)
		if !ok || strings.TrimSpace(raw) == "" {
			return def
		}
		v, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return def
		}
		return v
	}
	getBool := func(key string, def bool) bool {
		raw, ok := lookup(key)
		if !ok || strings.TrimSpace(raw) == "" {
			return def
		}
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "true", "1", "yes", "on":
			return true
		case "false", "0", "no", "off":
			return false
		default:
			return def
		}
	}

	cfg.GlobalDailyRequests = getInt("STUDENT_AI_GLOBAL_DAILY_LIMIT", getInt("STUDENT_AI_GLOBAL_DAILY_REQUEST_LIMIT", cfg.GlobalDailyRequests))
	cfg.GlobalDailyBudgetUSD = getFloat("STUDENT_AI_GLOBAL_DAILY_BUDGET_USD", cfg.GlobalDailyBudgetUSD)
	cfg.StudentDailyRequests = getInt("STUDENT_AI_DAILY_LIMIT", getInt("STUDENT_AI_DAILY_REQUEST_LIMIT", cfg.StudentDailyRequests))
	cfg.StudentDailyBudgetUSD = getFloat("STUDENT_AI_DAILY_BUDGET_USD", cfg.StudentDailyBudgetUSD)
	cfg.UnenrolledEnabled = getBool("STUDENT_AI_UNENROLLED_ENABLED", cfg.UnenrolledEnabled)
	cfg.UnenrolledDailyRequests = getInt("STUDENT_AI_UNENROLLED_DAILY_LIMIT", getInt("STUDENT_AI_UNENROLLED_DAILY_REQUEST_LIMIT", cfg.UnenrolledDailyRequests))
	cfg.UnenrolledDailyUSD = getFloat("STUDENT_AI_UNENROLLED_DAILY_BUDGET_USD", cfg.UnenrolledDailyUSD)
	return cfg
}

// StudentAIBudgetGrant summarizes an approved atomic budget reservation.
type StudentAIBudgetGrant struct {
	WindowDate     string
	UsedRequests   int
	MaxRequests    int
	RemainingQuota int
	Enrolled       bool
}

func secondsUntilNextUTCDay(now time.Time) int {
	u := now.UTC()
	next := time.Date(u.Year(), u.Month(), u.Day()+1, 0, 0, 0, 0, time.UTC)
	sec := int(math.Ceil(next.Sub(u).Seconds()))
	if sec < 60 {
		return 60
	}
	return sec
}

// CheckAndConsumeStudentAIBudget verifies student eligibility (enrolled vs unenrolled low-quota/switch)
// and atomically reserves 1 request in PG16 ai_usage_quotas across both global and per-student daily scopes.
// Lock order is strictly ('global:student', window_date) -> ('user:<id>', window_date) to eliminate deadlocks.
func CheckAndConsumeStudentAIBudget(
	ctx context.Context,
	pool *pgxpool.Pool,
	studentID string,
	now time.Time,
	cfg StudentAIBudgetConfig,
) (StudentAIBudgetGrant, error) {
	if pool == nil {
		return StudentAIBudgetGrant{}, errServiceUnavailable("数据库服务暂不可用")
	}
	studentID = strings.TrimSpace(studentID)
	if studentID == "" {
		return StudentAIBudgetGrant{}, errForbidden("没有权限")
	}

	var role string
	var disabled bool
	err := pool.QueryRow(ctx, `SELECT role, disabled FROM users WHERE id = $1`, studentID).Scan(&role, &disabled)
	if err != nil {
		if db.IsNotFound(err) {
			return StudentAIBudgetGrant{}, errForbidden("没有权限")
		}
		return StudentAIBudgetGrant{}, err
	}
	if disabled || role != "student" {
		return StudentAIBudgetGrant{}, errForbidden("没有权限")
	}

	var enrolled bool
	if err := pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM memberships m
			JOIN classes c ON c.id = m.class_id
			JOIN users t ON t.id = c.owner_id
			WHERE m.student_id = $1 AND NOT t.disabled
		)`, studentID).Scan(&enrolled); err != nil {
		return StudentAIBudgetGrant{}, err
	}

	retrySec := secondsUntilNextUTCDay(now)
	if !enrolled && !cfg.UnenrolledEnabled {
		return StudentAIBudgetGrant{}, errForbidden("当前仅向已加入班级的学生开放共享 AI 辅助，请先加入班级后再试（错题查看与手动订正不受影响）")
	}

	userMaxReqs := cfg.StudentDailyRequests
	userMaxUSD := cfg.StudentDailyBudgetUSD
	if !enrolled {
		userMaxReqs = cfg.UnenrolledDailyRequests
		userMaxUSD = cfg.UnenrolledDailyUSD
	}

	if cfg.GlobalDailyRequests <= 0 || cfg.GlobalDailyBudgetUSD <= 0 {
		return StudentAIBudgetGrant{}, errTooMany("今日共享 AI 辅助总预算已达上限，请明日再试（错题查看与手动订正不受影响）", retrySec)
	}
	if userMaxReqs <= 0 || userMaxUSD <= 0 {
		if !enrolled {
			return StudentAIBudgetGrant{}, errTooMany("无班级体验账号今日 AI 辅助额度已用完，加入班级后可获得正式学习额度", retrySec)
		}
		return StudentAIBudgetGrant{}, errTooMany("今日个人 AI 辅助额度已达上限，请明日再试（错题查看与手动订正不受影响）", retrySec)
	}

	utcNow := now.UTC()
	windowDate := utcNow.Format("2006-01-02")

	grant, txErr := withTxRetry(ctx, func() (StudentAIBudgetGrant, error) {
		tx, bErr := pool.BeginTx(ctx, pgx.TxOptions{})
		if bErr != nil {
			return StudentAIBudgetGrant{}, bErr
		}
		defer func() { _ = tx.Rollback(ctx) }()

		var globalCnt int
		err := tx.QueryRow(ctx, `
			INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
			VALUES ($1, $2::date, 1, $3)
			ON CONFLICT (scope_key, window_date) DO UPDATE
			  SET request_count = ai_usage_quotas.request_count + 1,
			      updated_at = EXCLUDED.updated_at
			WHERE ai_usage_quotas.request_count < $4
			  AND ai_usage_quotas.estimated_cost_usd < $5
			RETURNING request_count`,
			globalStudentQuotaScope, windowDate, utcNow, cfg.GlobalDailyRequests, cfg.GlobalDailyBudgetUSD,
		).Scan(&globalCnt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return StudentAIBudgetGrant{}, errTooMany("今日共享 AI 辅助总预算已达上限，请明日再试（错题查看与手动订正不受影响）", retrySec)
			}
			return StudentAIBudgetGrant{}, err
		}

		var userCnt int
		err = tx.QueryRow(ctx, `
			INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, updated_at)
			VALUES ($1, $2::date, 1, $3)
			ON CONFLICT (scope_key, window_date) DO UPDATE
			  SET request_count = ai_usage_quotas.request_count + 1,
			      updated_at = EXCLUDED.updated_at
			WHERE ai_usage_quotas.request_count < $4
			  AND ai_usage_quotas.estimated_cost_usd < $5
			RETURNING request_count`,
			userStudentQuotaPrefix+studentID, windowDate, utcNow, userMaxReqs, userMaxUSD,
		).Scan(&userCnt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				if !enrolled {
					return StudentAIBudgetGrant{}, errTooMany("无班级体验账号今日 AI 辅助额度已用完，加入班级后可获得正式学习额度", retrySec)
				}
				return StudentAIBudgetGrant{}, errTooMany("今日个人 AI 辅助额度已达上限，请明日再试（错题查看与手动订正不受影响）", retrySec)
			}
			return StudentAIBudgetGrant{}, err
		}

		if cErr := tx.Commit(ctx); cErr != nil {
			return StudentAIBudgetGrant{}, cErr
		}
		return StudentAIBudgetGrant{
			WindowDate:     windowDate,
			UsedRequests:   userCnt,
			MaxRequests:    userMaxReqs,
			RemainingQuota: max(0, userMaxReqs-userCnt),
			Enrolled:       enrolled,
		}, nil
	})
	if txErr != nil {
		if se, ok := IsStatusError(txErr); ok && se.Status == http.StatusConflict {
			return StudentAIBudgetGrant{}, errTooMany("当前 AI 辅导请求繁忙，请稍后重试", 3)
		}
		return StudentAIBudgetGrant{}, txErr
	}
	return grant, nil
}

// RecordStudentAIUsage atomically accumulates post-call token and USD usage into ai_usage_quotas
// in the same deterministic lock order ('global:student' -> 'user:<id>').
func RecordStudentAIUsage(
	ctx context.Context,
	pool *pgxpool.Pool,
	studentID string,
	now time.Time,
	tokens int64,
	costUSD float64,
) error {
	if pool == nil || strings.TrimSpace(studentID) == "" {
		return nil
	}
	if tokens < 0 {
		tokens = 0
	}
	if math.IsNaN(costUSD) || math.IsInf(costUSD, 0) || costUSD < 0 {
		costUSD = 0
	}
	if tokens == 0 && costUSD == 0 {
		return nil
	}
	utcNow := now.UTC()
	windowDate := utcNow.Format("2006-01-02")

	_, err := withTxRetry(ctx, func() (struct{}, error) {
		tx, bErr := pool.BeginTx(ctx, pgx.TxOptions{})
		if bErr != nil {
			return struct{}{}, bErr
		}
		defer func() { _ = tx.Rollback(ctx) }()
		for _, scope := range []string{globalStudentQuotaScope, userStudentQuotaPrefix + strings.TrimSpace(studentID)} {
			if _, eErr := tx.Exec(ctx, `
				INSERT INTO ai_usage_quotas (scope_key, window_date, request_count, total_tokens, estimated_cost_usd, updated_at)
				VALUES ($1, $2::date, 0, $3, $4, $5)
				ON CONFLICT (scope_key, window_date) DO UPDATE
				  SET total_tokens = ai_usage_quotas.total_tokens + EXCLUDED.total_tokens,
				      estimated_cost_usd = ai_usage_quotas.estimated_cost_usd + EXCLUDED.estimated_cost_usd,
				      updated_at = EXCLUDED.updated_at`,
				scope, windowDate, tokens, costUSD, utcNow,
			); eErr != nil {
				return struct{}{}, eErr
			}
		}
		return struct{}{}, tx.Commit(ctx)
	})
	return err
}
