package grader

import (
	"fmt"
	"math"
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
	MaxScoreExact            *float64 `json:"maxScoreExact"`
	MaxScoreMae              *float64 `json:"maxScoreMae"`
	TotalMaxScoreAccuracy    *float64 `json:"totalMaxScoreAccuracy"`
	TotalMaxScoreMae         *float64 `json:"totalMaxScoreMae"`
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

// EvalResult holds the evaluated metrics, per-question ok/bad outcome map, and maxScore deviation details.
type EvalResult struct {
	Metrics            EvalMetrics                  `json:"metrics"`
	Outcome            map[string]string            `json:"outcome"`
	MaxScoreDiffs      []EvalQuestionMaxScoreDiff   `json:"maxScoreDiffs,omitempty"`
	TotalMaxScoreDiffs []EvalSubmissionMaxScoreDiff `json:"totalMaxScoreDiffs,omitempty"`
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
		exactMaxScore, exactTotalMax       int
		reads, needed, flagged, stepCov    int
		rcTrig, rcDisagree, rcCaught, rcMR int
		totalInTok, totalOutTok            int64
		totalCostUsd, scoreErrSum          float64
		maxScoreErrSum, totalMaxErrSum     float64
		totalDurationMs                    int64
	)
	seenCalls := make(map[string]bool)
	outcome := make(map[string]string)
	var maxScoreDiffs []EvalQuestionMaxScoreDiff
	totalMaxDiffs := make([]EvalSubmissionMaxScoreDiff, 0, len(samples))

	for _, s := range samples {
		totalDurationMs += s.DurationMs
		rows := make(map[string]EvalPrediction, len(s.Predictions))
		expected := make(map[string]bool, len(s.Truth.Questions))
		var truthTotalMax, predTotalMax float64
		for _, q := range s.Truth.Questions {
			expected[NormalizeQuestionNo(q.No)] = true
			truthTotalMax += q.MaxScore
		}

		for _, p := range s.Predictions {
			predTotalMax += p.MaxScore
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
				maxDiff := roundDelta6(p.MaxScore - q.MaxScore)
				maxScoreErrSum += math.Abs(maxDiff)
				if math.Abs(maxDiff) < 1e-6 {
					exactMaxScore++
				} else {
					maxScoreDiffs = append(maxScoreDiffs, EvalQuestionMaxScoreDiff{
						Key: s.Truth.SubmissionID + "/" + q.No, TruthMax: q.MaxScore, PredictedMax: p.MaxScore, Delta: maxDiff,
					})
				}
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
			maxExactQ := hasP && math.Abs(p.MaxScore-q.MaxScore) < 1e-6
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
			okFlag := same && maxExactQ
			if q.MustReview {
				okFlag = reviewed && maxExactQ
			}
			if okFlag {
				outcome[s.Truth.SubmissionID+"/"+q.No] = "ok"
			} else {
				outcome[s.Truth.SubmissionID+"/"+q.No] = "bad"
			}
		}
		totalDelta := roundDelta6(predTotalMax - truthTotalMax)
		totalMaxErrSum += math.Abs(totalDelta)
		totalExact := math.Abs(totalDelta) < 1e-6
		if totalExact {
			exactTotalMax++
		}
		totalMaxDiffs = append(totalMaxDiffs, EvalSubmissionMaxScoreDiff{
			SubmissionID: s.Truth.SubmissionID, TruthTotalMax: roundDelta6(truthTotalMax),
			PredTotalMax: roundDelta6(predTotalMax), Delta: totalDelta, Exact: totalExact,
		})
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
		MaxScoreExact:            ratio(exactMaxScore, matched),
		MaxScoreMae:              ratioF(maxScoreErrSum, matched),
		TotalMaxScoreAccuracy:    ratio(exactTotalMax, len(samples)),
		TotalMaxScoreMae:         ratioF(totalMaxErrSum, len(samples)),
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
	return EvalResult{
		Metrics:            metrics,
		Outcome:            outcome,
		MaxScoreDiffs:      maxScoreDiffs,
		TotalMaxScoreDiffs: totalMaxDiffs,
	}
}

func derefFloat(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
}
