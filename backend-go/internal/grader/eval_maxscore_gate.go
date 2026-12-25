package grader

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
)

// EvalQuestionMaxScoreDiff records a per-question maxScore mismatch (predicted vs truth) (#104).
type EvalQuestionMaxScoreDiff struct {
	Key          string  `json:"key"`
	TruthMax     float64 `json:"truthMaxScore"`
	PredictedMax float64 `json:"predictedMaxScore"`
	Delta        float64 `json:"delta"`
}

// EvalSubmissionMaxScoreDiff records a whole-paper totalMaxScore comparison per sample (#104).
type EvalSubmissionMaxScoreDiff struct {
	SubmissionID  string  `json:"submissionId"`
	TruthTotalMax float64 `json:"truthTotalMaxScore"`
	PredTotalMax  float64 `json:"predictedTotalMaxScore"`
	Delta         float64 `json:"delta"`
	Exact         bool    `json:"exact"`
}

// EvalStrictGateThresholds configures the offline strict quality gate (#104).
type EvalStrictGateThresholds struct {
	MinQuestionRecall        float64
	MinSelectiveAccuracy     float64
	MinExactScoreAccuracy    float64
	MinMaxScoreExact         float64
	MinTotalMaxScoreAccuracy float64
	MaxExtra                 int
	MaxDuplicate             int
}

// DefaultEvalStrictGateThresholds returns strict 100% accuracy thresholds for offline regression gates.
func DefaultEvalStrictGateThresholds() EvalStrictGateThresholds {
	return EvalStrictGateThresholds{
		MinQuestionRecall:        1.0,
		MinSelectiveAccuracy:     1.0,
		MinExactScoreAccuracy:    1.0,
		MinMaxScoreExact:         1.0,
		MinTotalMaxScoreAccuracy: 1.0,
		MaxExtra:                 0,
		MaxDuplicate:             0,
	}
}

// EvalStrictGateResult holds the strict-gate pass/fail decision, failure reasons, and diagnostic deviations (#104).
type EvalStrictGateResult struct {
	Passed      bool     `json:"passed"`
	Failures    []string `json:"failures"`
	Diagnostics []string `json:"diagnostics,omitempty"`
}

// EvaluateStrictGate enforces offline eval quality gates including maxScoreExact and totalMaxScoreAccuracy (#104).
// Custom thresholds < 1.0 are respected: per-item deviations only cause failure when the corresponding metric fails its threshold (#104 P1-8).
func EvaluateStrictGate(res EvalResult, custom ...EvalStrictGateThresholds) EvalStrictGateResult {
	th := DefaultEvalStrictGateThresholds()
	if len(custom) > 0 {
		th = custom[0]
	}
	m := res.Metrics
	var failures, diagnostics []string

	checkMin := func(name string, got *float64, minVal float64) bool {
		if minVal <= 0 {
			return true
		}
		if got == nil {
			failures = append(failures, fmt.Sprintf("%s 缺失（阈值 >= %.3f）", name, minVal))
			return false
		}
		if *got+1e-9 < minVal {
			failures = append(failures, fmt.Sprintf("%s = %.4f 低于严格门阈值 %.4f", name, *got, minVal))
			return false
		}
		return true
	}

	checkMin("questionRecall", m.QuestionRecall, th.MinQuestionRecall)
	checkMin("selectiveAccuracy", m.SelectiveAccuracy, th.MinSelectiveAccuracy)
	checkMin("exactScoreAccuracy", m.ExactScoreAccuracy, th.MinExactScoreAccuracy)
	maxExactOK := checkMin("maxScoreExact", m.MaxScoreExact, th.MinMaxScoreExact)
	totalMaxOK := checkMin("totalMaxScoreAccuracy", m.TotalMaxScoreAccuracy, th.MinTotalMaxScoreAccuracy)

	if m.Extra > th.MaxExtra {
		failures = append(failures, fmt.Sprintf("extra = %d 超过上限 %d", m.Extra, th.MaxExtra))
	}
	if m.Duplicate > th.MaxDuplicate {
		failures = append(failures, fmt.Sprintf("duplicate = %d 超过上限 %d", m.Duplicate, th.MaxDuplicate))
	}
	for _, d := range res.MaxScoreDiffs {
		msg := fmt.Sprintf("单题满分偏差 %s: truth=%g pred=%g (delta=%+g)", d.Key, d.TruthMax, d.PredictedMax, roundDelta6(d.Delta))
		diagnostics = append(diagnostics, msg)
		if !maxExactOK {
			failures = append(failures, msg)
		}
	}
	for _, sd := range res.TotalMaxScoreDiffs {
		if !sd.Exact {
			msg := fmt.Sprintf("整卷总满分偏差 %s: truth=%g pred=%g (delta=%+g)", sd.SubmissionID, sd.TruthTotalMax, sd.PredTotalMax, roundDelta6(sd.Delta))
			diagnostics = append(diagnostics, msg)
			if !totalMaxOK {
				failures = append(failures, msg)
			}
		}
	}
	return EvalStrictGateResult{
		Passed:      len(failures) == 0,
		Failures:    failures,
		Diagnostics: diagnostics,
	}
}

// FormatMaxScoreDeviationSection renders a dedicated Markdown section listing per-question & per-paper maxScore deviations (#104).
func FormatMaxScoreDeviationSection(res EvalResult) string {
	var lines []string
	if len(res.MaxScoreDiffs) > 0 {
		lines = append(lines, "", "### 单题满分偏差明细", "", "| 题目 | 真值满分 | 预测满分 | 偏差 (pred - truth) |", "|---|---:|---:|---:|")
		for _, d := range res.MaxScoreDiffs {
			lines = append(lines, fmt.Sprintf("| `%s` | %g | %g | %+g |", d.Key, roundDelta6(d.TruthMax), roundDelta6(d.PredictedMax), roundDelta6(d.Delta)))
		}
	}
	var badSubs []EvalSubmissionMaxScoreDiff
	for _, sd := range res.TotalMaxScoreDiffs {
		if !sd.Exact {
			badSubs = append(badSubs, sd)
		}
	}
	if len(badSubs) > 0 {
		lines = append(lines, "", "### 整卷总满分偏差明细", "", "| 答卷 | 真值总满分 | 预测总满分 | 偏差 (pred - truth) |", "|---|---:|---:|---:|")
		for _, sd := range badSubs {
			lines = append(lines, fmt.Sprintf("| `%s` | %g | %g | %+g |", sd.SubmissionID, roundDelta6(sd.TruthTotalMax), roundDelta6(sd.PredTotalMax), roundDelta6(sd.Delta)))
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

func roundDelta6(v float64) float64 {
	return math.Round(v*1e6) / 1e6
}

func subDeltaPtr(cur, base *float64) *float64 {
	if cur == nil || base == nil {
		return nil
	}
	v := math.Round((*cur-*base)*1e6) / 1e6
	return &v
}

func int64PtrToFloat(p *int64) *float64 {
	if p == nil {
		return nil
	}
	v := float64(*p)
	return &v
}

// CompareScorecards compares current and baseline EvalResults identically to evals/src/index.ts.
func CompareScorecards(current, baseline EvalResult) (ScorecardComparison, error) {
	if len(current.Outcome) != len(baseline.Outcome) {
		return ScorecardComparison{}, errors.New("Baseline question keys differ")
	}
	keys := make([]string, 0, len(current.Outcome))
	for k := range current.Outcome {
		if _, ok := baseline.Outcome[k]; !ok {
			return ScorecardComparison{}, errors.New("Baseline question keys differ")
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	improved := make([]string, 0)
	regressed := make([]string, 0)
	for _, k := range keys {
		if baseline.Outcome[k] == "bad" && current.Outcome[k] == "ok" {
			improved = append(improved, k)
		}
		if baseline.Outcome[k] == "ok" && current.Outcome[k] == "bad" {
			regressed = append(regressed, k)
		}
	}
	curCost, baseCost := current.Metrics.TotalCostUsd, baseline.Metrics.TotalCostUsd
	return ScorecardComparison{
		Improved:  improved,
		Regressed: regressed,
		Delta: map[string]*float64{
			"questionRecall":        subDeltaPtr(current.Metrics.QuestionRecall, baseline.Metrics.QuestionRecall),
			"coverage":              subDeltaPtr(current.Metrics.Coverage, baseline.Metrics.Coverage),
			"selectiveAccuracy":     subDeltaPtr(current.Metrics.SelectiveAccuracy, baseline.Metrics.SelectiveAccuracy),
			"exactScoreAccuracy":    subDeltaPtr(current.Metrics.ExactScoreAccuracy, baseline.Metrics.ExactScoreAccuracy),
			"scoreMae":              subDeltaPtr(current.Metrics.ScoreMae, baseline.Metrics.ScoreMae),
			"maxScoreExact":         subDeltaPtr(current.Metrics.MaxScoreExact, baseline.Metrics.MaxScoreExact),
			"maxScoreMae":           subDeltaPtr(current.Metrics.MaxScoreMae, baseline.Metrics.MaxScoreMae),
			"totalMaxScoreAccuracy": subDeltaPtr(current.Metrics.TotalMaxScoreAccuracy, baseline.Metrics.TotalMaxScoreAccuracy),
			"totalMaxScoreMae":      subDeltaPtr(current.Metrics.TotalMaxScoreMae, baseline.Metrics.TotalMaxScoreMae),
			"mustReviewRecall":      subDeltaPtr(current.Metrics.MustReviewRecall, baseline.Metrics.MustReviewRecall),
			"stepChainCoverage":     subDeltaPtr(current.Metrics.StepChainCoverage, baseline.Metrics.StepChainCoverage),
			"totalCostUsd":          subDeltaPtr(&curCost, &baseCost),
			"avgDurationMs":         subDeltaPtr(int64PtrToFloat(current.Metrics.AvgDurationMs), int64PtrToFloat(baseline.Metrics.AvgDurationMs)),
		},
	}, nil
}

// FormatComparisonMarkdown formats a scorecard as Markdown including maxScore & totalMaxScore metrics (#104).
func FormatComparisonMarkdown(split, datasetFingerprint string, profile map[string]any, metrics EvalMetrics, comparison *ScorecardComparison) string {
	fmtPct := func(v *float64) string {
		if v == nil {
			return "—"
		}
		return fmt.Sprintf("%.1f%%", *v*100)
	}
	fmtNum := func(v *float64) string {
		if v == nil {
			return "—"
		}
		return fmt.Sprintf("%.3f", *v)
	}
	fmtDelta := func(v *float64, pct bool) string {
		if v == nil {
			return "—"
		}
		sign := ""
		if *v > 0 {
			sign = "+"
		}
		if pct {
			return fmt.Sprintf("%s%.1fpp", sign, *v*100)
		}
		return fmt.Sprintf("%s%.3f", sign, *v)
	}
	fpShort := datasetFingerprint
	if len(fpShort) > 16 {
		fpShort = fpShort[:16]
	}
	avgDur := "—"
	if metrics.AvgDurationMs != nil {
		avgDur = fmt.Sprintf("%d", *metrics.AvgDurationMs)
	}
	var d map[string]*float64
	if comparison != nil {
		d = comparison.Delta
	}
	lines := []string{
		fmt.Sprintf("# Hongbi Eval 量化计分卡（split: `%s`）", split),
		"",
		fmt.Sprintf("- 数据集指纹：`%s`", fpShort),
	}
	if len(profile) > 0 {
		if b, err := json.Marshal(profile); err == nil {
			lines = append(lines, fmt.Sprintf("- 参数配置：`%s`", string(b)))
		}
	}
	lines = append(lines,
		"",
		"| 指标 | 当前值 | 基线增量 |",
		"|---|---:|---:|",
		fmt.Sprintf("| 题目召回率 (questionRecall) | %s | %s |", fmtPct(metrics.QuestionRecall), fmtDelta(d["questionRecall"], true)),
		fmt.Sprintf("| 自动判分覆盖率 (coverage) | %s | %s |", fmtPct(metrics.Coverage), fmtDelta(d["coverage"], true)),
		fmt.Sprintf("| 选择性准确率 (selectiveAccuracy) | %s | %s |", fmtPct(metrics.SelectiveAccuracy), fmtDelta(d["selectiveAccuracy"], true)),
		fmt.Sprintf("| 精确得分率 (exactScoreAccuracy) | %s | %s |", fmtPct(metrics.ExactScoreAccuracy), fmtDelta(d["exactScoreAccuracy"], true)),
		fmt.Sprintf("| 分数 MAE (scoreMae) | %s | %s |", fmtNum(metrics.ScoreMae), fmtDelta(d["scoreMae"], false)),
		fmt.Sprintf("| 单题满分精确率 (maxScoreExact) | %s | %s |", fmtPct(metrics.MaxScoreExact), fmtDelta(d["maxScoreExact"], true)),
		fmt.Sprintf("| 单题满分偏差 MAE (maxScoreMae) | %s | %s |", fmtNum(metrics.MaxScoreMae), fmtDelta(d["maxScoreMae"], false)),
		fmt.Sprintf("| 整卷总满分准确率 (totalMaxScoreAccuracy) | %s | %s |", fmtPct(metrics.TotalMaxScoreAccuracy), fmtDelta(d["totalMaxScoreAccuracy"], true)),
		fmt.Sprintf("| 整卷总满分偏差 MAE (totalMaxScoreMae) | %s | %s |", fmtNum(metrics.TotalMaxScoreMae), fmtDelta(d["totalMaxScoreMae"], false)),
		fmt.Sprintf("| 必复核召回 (mustReviewRecall) | %s | %s |", fmtPct(metrics.MustReviewRecall), fmtDelta(d["mustReviewRecall"], true)),
		fmt.Sprintf("| 过程链覆盖 (stepChainCoverage) | %s | %s |", fmtPct(metrics.StepChainCoverage), fmtDelta(d["stepChainCoverage"], true)),
		fmt.Sprintf("| 独立挑刺触发 / 分歧 / 纠偏 / 拦下必审 | %d / %d / %d / %d | — |",
			metrics.RecheckTriggered, metrics.RecheckDisagreed, metrics.RecheckCaughtErrors, metrics.RecheckFlaggedMustReview),
		fmt.Sprintf("| 总 Token (in / out) | %d / %d | — |", metrics.TotalInputTokens, metrics.TotalOutputTokens),
		fmt.Sprintf("| 总费用 (USD) / 均耗 (ms) | $%.4f / %s ms | %s |", metrics.TotalCostUsd, avgDur, fmtDelta(d["totalCostUsd"], false)),
	)
	if comparison != nil {
		lines = append(lines,
			"",
			fmt.Sprintf("- 相对基线改善（bad → ok）：**%d** 题", len(comparison.Improved)),
			fmt.Sprintf("- 相对基线回退（ok → bad）：**%d** 题", len(comparison.Regressed)),
		)
	}
	return strings.Join(lines, "\n") + "\n"
}
