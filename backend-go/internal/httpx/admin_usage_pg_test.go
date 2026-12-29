package httpx_test

import (
	"math"
	"net/http"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

// @regression HB-REG-REAL-E2E-20261229
func TestAdminUsageRestartDedupAndStudentQuota(t *testing.T) {
	f := newFixture(t, nil)
	now := f.server.Now()
	f.seedUser("ledger-admin", "ledger_admin", "admin", "UsageAdminPass21!", false, now)
	f.seedUser("ledger-student", "ledger_student", "student", "UsageStudentPass21!", false, now)
	cookie := f.loginAs("ledger_admin", "UsageAdminPass21!")
	meta := agent.AIMeta{CallID: "extract-01", Model: "model-x", InputTokens: 70, CachedInputTokens: 50, OutputTokens: 20}
	f.server.AuxUsage().RecordMeta("ledger-admin", "extract", meta)
	restarted, err := httpx.NewServer(httpx.ServerDeps{Config: f.cfg, Pool: f.pg.Pool, Box: f.box})
	if err != nil {
		t.Fatal(err)
	}
	defer httpx.CloseM2CHubs(restarted)
	defer httpx.CloseM3BHubs(restarted)
	f.server = restarted
	f.server.AuxUsage().RecordMeta("ledger-admin", "extract", meta)
	f.server.AuxUsage().RecordMeta("ledger-student", "helper", agent.AIMeta{CallID: "hint-01", Model: "tutor", InputTokens: 15, OutputTokens: 5, CostUsd: 0.03})
	_, err = f.pg.Pool.Exec(t.Context(), `INSERT INTO ai_usage_quotas(scope_key,window_date,request_count,total_tokens,estimated_cost_usd) VALUES
		('global:student',$1,99,9000,1),('user:ledger-student',$1,2,120,0.03),('user:ledger-student',$1::date-1,3,400,0.04)`, now.Format("2006-01-02"))
	if err != nil {
		t.Fatal(err)
	}
	overview := decodeJSON[httpx.AdminOverviewResponse](t, f.do(http.MethodGet, "/admin/overview", nil, cookie, nil))
	extract := overview.UsageByStage["extract"]
	if overview.Usage.TotalTokens != 110 || extract.TotalTokens != 90 || extract.CachedInputTokens != 50 || extract.UncachedTokens != 40 ||
		!extract.HasUnpriced || len(extract.UnpricedModels) != 1 || extract.UnpricedModels[0] != "model-x" || overview.UsageByStage["student"].TotalTokens != 20 {
		t.Fatalf("incorrect stages after restart: %+v", overview)
	}
	users := decodeJSON[[]httpx.AdminUserView](t, f.do(http.MethodGet, "/admin/users", nil, cookie, nil))
	if len(users) != 2 || users[0].Stats.Quota != nil {
		t.Fatalf("unexpected admin quota: %+v", users)
	}
	q := users[1].Stats.Quota
	if q == nil || q.TodayRequests != 2 || q.TotalRequests != 5 || q.TodayTokens != 120 || q.TotalTokens != 520 || q.TodayCostUSD != 0.03 {
		t.Fatalf("quota=%+v", q)
	}
	f.server.AuxUsage().RecordCalls("ledger-admin",
		httpx.AuxCall{Stage: "probe", Model: "vision", InputTokens: math.MaxInt64, CachedInputTokens: math.MaxInt64, OutputTokens: 2},
		httpx.AuxCall{Stage: "probe", InputTokens: 12, CachedInputTokens: 4})
	overview = decodeJSON[httpx.AdminOverviewResponse](t, f.do(http.MethodGet, "/admin/overview", nil, cookie, nil))
	probe := overview.UsageByStage["probe"]
	if overview.Usage.TotalTokens != math.MaxInt64 || probe.TotalTokens != math.MaxInt64 ||
		probe.CachedInputTokens != math.MaxInt64 || probe.UncachedTokens != 10 ||
		len(probe.UnpricedModels) != 1 || probe.UnpricedModels[0] != "vision" {
		t.Fatalf("unexpected probe usage: %+v", overview)
	}
}
