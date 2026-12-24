package grader

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// EvalTruthQuestion matches evals/src/index.ts groundTruth.questions[].
type EvalTruthQuestion struct {
	No                 string  `json:"no"`
	VerdictTruth       string  `json:"verdict_truth"`
	EarnedTruth        float64 `json:"earned_truth"`
	MaxScore           float64 `json:"max_score"`
	StudentAnswerTruth string  `json:"student_answer_truth"`
	MustReview         bool    `json:"must_review"`
}

// EvalGroundTruth matches evals/src/index.ts Truth.
type EvalGroundTruth struct {
	SubmissionID string              `json:"submission_id"`
	Split        string              `json:"split"`
	Questions    []EvalTruthQuestion `json:"questions"`
}

// EvalPrediction matches evals/src/index.ts EvalPrediction.
type EvalPrediction struct {
	GradedQuestion
	PrimaryStatus string `json:"primaryStatus,omitempty"`
}

// EvalSample matches evals/src/index.ts Sample.
type EvalSample struct {
	Truth       EvalGroundTruth  `json:"truth"`
	Predictions []EvalPrediction `json:"predictions"`
	DurationMs  int64            `json:"durationMs"`
}

// EvalMetrics ports all 18 core metrics from evals/src/index.ts.
type EvalMetrics struct {
	QuestionRecall           *float64 `json:"questionRecall"`
	Extra                    int      `json:"extra"`
	Duplicate                int      `json:"duplicate"`
	TranscriptAccuracy       *float64 `json:"transcriptAccuracy"`
	Coverage                 *float64 `json:"coverage"`
	SelectiveAccuracy        *float64 `json:"selectiveAccuracy"`
	ExactScoreAccuracy       *float64 `json:"exactScoreAccuracy"`
	ScoreMae                 *float64 `json:"scoreMae"`
	MustReviewRecall         *float64 `json:"mustReviewRecall"`
	StepChainCoverage        *float64 `json:"stepChainCoverage"`
	RecheckTriggered         int      `json:"recheckTriggered"`
	RecheckDisagreed         int      `json:"recheckDisagreed"`
	RecheckCaughtErrors      int      `json:"recheckCaughtErrors"`
	RecheckFlaggedMustReview int      `json:"recheckFlaggedMustReview"`
	TotalInputTokens         int64    `json:"totalInputTokens"`
	TotalOutputTokens        int64    `json:"totalOutputTokens"`
	TotalCostUsd             float64  `json:"totalCostUsd"`
	AvgDurationMs            *int64   `json:"avgDurationMs"`
}

// EvalResult holds the evaluated metrics and per-question ok/bad outcome map.
type EvalResult struct {
	Metrics EvalMetrics       `json:"metrics"`
	Outcome map[string]string `json:"outcome"`
}

// ScorecardComparison matches evals/src/index.ts ScorecardComparison.
type ScorecardComparison struct {
	Improved  []string            `json:"improved"`
	Regressed []string            `json:"regressed"`
	Delta     map[string]*float64 `json:"delta"`
}

// Evaluate computes all 18 core grading quality & cost metrics matching evals/src/index.ts evaluate().
func Evaluate(samples []EvalSample) EvalResult {
	var (
		count, matched, extra, duplicate   int
		graded, correct, exactScore        int
		reads, needed, flagged, stepCov    int
		rcTrig, rcDisagree, rcCaught, rcMR int
		totalInTok, totalOutTok            int64
		totalCostUsd, scoreErrSum          float64
		totalDurationMs                    int64
	)
	seenCalls := make(map[string]bool)
	outcome := make(map[string]string)

	for _, s := range samples {
		totalDurationMs += s.DurationMs
		rows := make(map[string]EvalPrediction, len(s.Predictions))
		expected := make(map[string]bool, len(s.Truth.Questions))
		for _, q := range s.Truth.Questions {
			expected[NormalizeQuestionNo(q.No)] = true
		}

		for _, p := range s.Predictions {
			key := NormalizeQuestionNo(p.QuestionNo)
			if _, exists := rows[key]; exists {
				duplicate++
			} else {
				rows[key] = p
			}
			if !expected[key] {
				extra++
			}
			if p.AIMeta != nil {
				type callEntry struct {
					key    string
					inTok  int64
					outTok int64
					cost   float64
				}
				primaryKey := fmt.Sprintf("legacy:%s:%s:%d:%d:%d",
					s.Truth.SubmissionID, p.AIMeta.Model, p.AIMeta.DurationMs, p.AIMeta.InputTokens, p.AIMeta.OutputTokens)
				if p.AIMeta.CallID != "" {
					primaryKey = "id:" + p.AIMeta.CallID
				}
				entries := []callEntry{{
					key: primaryKey, inTok: p.AIMeta.InputTokens, outTok: p.AIMeta.OutputTokens, cost: derefFloat(p.AIMeta.CostUsd),
				}}
				for _, ex := range p.AIMeta.ExtraCalls {
					entries = append(entries, callEntry{
						key: "id:" + ex.CallID, inTok: ex.InputTokens, outTok: ex.OutputTokens, cost: derefFloat(ex.CostUsd),
					})
				}
				for _, e := range entries {
					if seenCalls[e.key] {
						continue
					}
					seenCalls[e.key] = true
					totalInTok += e.inTok
					totalOutTok += e.outTok
					totalCostUsd += e.cost
				}
			}
		}

		for _, q := range s.Truth.Questions {
			p, hasP := rows[NormalizeQuestionNo(q.No)]
			count++
			if q.MustReview {
				needed++
			}
			if hasP {
				matched++
				if len(p.StudentSteps) > 0 || len(p.StepScores) > 0 {
					stepCov++
				}
				if p.Recheck != nil {
					rcTrig++
					if !p.Recheck.Agreed {
						rcDisagree++
						primaryDefinite := p.Score != nil && p.Verdict != "review"
						primaryMissed := primaryDefinite &&
							(p.Verdict != q.VerdictTruth || math.Abs(*p.Score-q.EarnedTruth) >= 1e-6)
						var recheckMatches bool
						if q.MustReview {
							recheckMatches = p.Recheck.Verdict == "review" && p.Recheck.Score == nil
						} else {
							recheckMatches = p.Recheck.Score != nil &&
								p.Recheck.Verdict == q.VerdictTruth &&
								math.Abs(*p.Recheck.Score-q.EarnedTruth) < 1e-6
						}
						if primaryMissed && recheckMatches {
							rcCaught++
						}
						primaryWasOK := p.Status == "ok"
						if p.PrimaryStatus != "" {
							primaryWasOK = p.PrimaryStatus == "ok"
						}
						if q.MustReview && primaryDefinite && primaryWasOK {
							rcMR++
						}
					}
				}
			}
			reviewed := hasP && p.Status == "needs_review"
			if q.MustReview && reviewed {
				flagged++
			}
			if hasP && strings.TrimSpace(norm.NFKC.String(p.StudentAnswerLatex)) == strings.TrimSpace(norm.NFKC.String(q.StudentAnswerTruth)) {
				reads++
			}
			valid := hasP && p.Status == "ok" && p.Score != nil
			exact := valid && math.Abs(*p.Score-q.EarnedTruth) < 1e-6
			same := exact && p.Verdict == q.VerdictTruth
			if valid {
				graded++
				scoreErrSum += math.Abs(*p.Score - q.EarnedTruth)
				if exact {
					exactScore++
				}
				if same {
					correct++
				}
			}
			okFlag := same
			if q.MustReview {
				okFlag = reviewed
			}
			if okFlag {
				outcome[s.Truth.SubmissionID+"/"+q.No] = "ok"
			} else {
				outcome[s.Truth.SubmissionID+"/"+q.No] = "bad"
			}
		}
	}

	ratio := func(n, d int) *float64 {
		if d == 0 {
			return nil
		}
		v := float64(n) / float64(d)
		return &v
	}
	ratioF := func(n float64, d int) *float64 {
		if d == 0 {
			return nil
		}
		v := n / float64(d)
		return &v
	}
	var avgDur *int64
	if len(samples) > 0 {
		v := int64(math.Round(float64(totalDurationMs) / float64(len(samples))))
		avgDur = &v
	}
	metrics := EvalMetrics{
		QuestionRecall:           ratio(matched, count),
		Extra:                    extra,
		Duplicate:                duplicate,
		TranscriptAccuracy:       ratio(reads, count),
		Coverage:                 ratio(graded, count),
		SelectiveAccuracy:        ratio(correct, graded),
		ExactScoreAccuracy:       ratio(exactScore, graded),
		ScoreMae:                 ratioF(scoreErrSum, graded),
		MustReviewRecall:         ratio(flagged, needed),
		StepChainCoverage:        ratio(stepCov, matched),
		RecheckTriggered:         rcTrig,
		RecheckDisagreed:         rcDisagree,
		RecheckCaughtErrors:      rcCaught,
		RecheckFlaggedMustReview: rcMR,
		TotalInputTokens:         totalInTok,
		TotalOutputTokens:        totalOutTok,
		TotalCostUsd:             math.Round(totalCostUsd*1e6) / 1e6,
		AvgDurationMs:            avgDur,
	}
	return EvalResult{Metrics: metrics, Outcome: outcome}
}

func derefFloat(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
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
			"questionRecall":     subDeltaPtr(current.Metrics.QuestionRecall, baseline.Metrics.QuestionRecall),
			"coverage":           subDeltaPtr(current.Metrics.Coverage, baseline.Metrics.Coverage),
			"selectiveAccuracy":  subDeltaPtr(current.Metrics.SelectiveAccuracy, baseline.Metrics.SelectiveAccuracy),
			"exactScoreAccuracy": subDeltaPtr(current.Metrics.ExactScoreAccuracy, baseline.Metrics.ExactScoreAccuracy),
			"scoreMae":           subDeltaPtr(current.Metrics.ScoreMae, baseline.Metrics.ScoreMae),
			"mustReviewRecall":   subDeltaPtr(current.Metrics.MustReviewRecall, baseline.Metrics.MustReviewRecall),
			"stepChainCoverage":  subDeltaPtr(current.Metrics.StepChainCoverage, baseline.Metrics.StepChainCoverage),
			"totalCostUsd":       subDeltaPtr(&curCost, &baseCost),
			"avgDurationMs":      subDeltaPtr(int64PtrToFloat(current.Metrics.AvgDurationMs), int64PtrToFloat(baseline.Metrics.AvgDurationMs)),
		},
	}, nil
}

// FormatComparisonMarkdown formats a scorecard as Markdown identically to evals/src/index.ts.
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
