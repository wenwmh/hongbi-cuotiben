package history

import (
	"net/url"
	"strings"
	"testing"
	"time"
)

// @regression HB-REG-REAL-E2E-20261229
func TestFilterValidateDailySourceAndAttemptRequirement(t *testing.T) {
	now := time.Date(2026, 11, 2, 10, 0, 0, 0, time.FixedZone("CST", 8*3600))
	for _, src := range []string{"", "all", "daily", "homework", "exit_ticket", "exam"} {
		f := FromQuery(url.Values{"source": {src}})
		if err := f.Validate(now); err != nil {
			t.Fatalf("source %q should be valid, got error: %v", src, err)
		}
		wantAttempt := src != "" && src != "all"
		if f.RequiresAttempt() != wantAttempt {
			t.Fatalf("source %q RequiresAttempt() = %v, want %v", src, f.RequiresAttempt(), wantAttempt)
		}
	}

	dailyQuarter := FromQuery(url.Values{"window": {"quarter"}, "source": {"daily"}})
	if err := dailyQuarter.Validate(now); err != nil {
		t.Fatalf("daily quarter should be valid: %v", err)
	}
	if dailyQuarter.From != "2026-10-01" || dailyQuarter.To != "2027-01-01" {
		t.Fatalf("unexpected quarter bounds: %s .. %s", dailyQuarter.From, dailyQuarter.To)
	}

	invalid := FromQuery(url.Values{"source": {"quiz"}})
	if err := invalid.Validate(now); err == nil {
		t.Fatal("expected invalid source to fail validation")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestAttemptsSQLDailyAndEffectiveSourceContract(t *testing.T) {
	for _, want := range []string{
		"(出门考|出门测|出口测|随堂测)",
		"(期中|期末|月考|统考|模拟考|阶段测)",
		"$5::text='daily'",
		"IN ('homework','exit_ticket')",
		"b.assessment_date>=nullif($3,'')::date AND b.assessment_date<nullif($4,'')::date",
	} {
		if !strings.Contains(attemptsSQL, want) {
			t.Fatalf("attemptsSQL missing expected clause %q", want)
		}
	}
	if strings.Contains(attemptsSQL, "coalesce(b.assessment_date") || strings.Contains(attemptsSQL, "COALESCE(b.assessment_date") {
		t.Fatal("attemptsSQL must not fall back NULL assessment_date to created_at")
	}
}
