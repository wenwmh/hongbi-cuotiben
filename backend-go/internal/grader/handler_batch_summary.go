package grader

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type batchSummaryWeakQ struct {
	QuestionNo string   `json:"questionNo"`
	ErrorRate  *float64 `json:"errorRate,omitempty"`
	Issue      string   `json:"issue"`
	Advice     string   `json:"advice"`
}

type batchSummaryAttentionStu struct {
	Label  string `json:"label"`
	Reason string `json:"reason"`
}

type BatchAISummary struct {
	GeneratedAt       string                     `json:"generatedAt"`
	Overview          string                     `json:"overview"`
	WeakQuestions     []batchSummaryWeakQ        `json:"weakQuestions"`
	AttentionStudents []batchSummaryAttentionStu `json:"attentionStudents"`
	TeachingAdvice    []string                   `json:"teachingAdvice"`
}

type batchSummaryInputPayload struct {
	BatchTitle    string                     `json:"batchTitle"`
	DoneCount     int                        `json:"doneCount"`
	AverageScore  *float64                   `json:"averageScore"`
	MaxScore      *float64                   `json:"maxScore"`
	QuestionStats []batchSummaryQuestionStat `json:"questionStats"`
	StudentScores []batchSummaryStudentScore `json:"studentScores"`
}

type batchSummaryQuestionStat struct {
	QuestionNo     string   `json:"questionNo"`
	Attempts       int      `json:"attempts"`
	AvgScore       float64  `json:"avgScore"`
	MaxScore       float64  `json:"maxScore"`
	ErrorRate      float64  `json:"errorRate"`
	SampleComments []string `json:"sampleComments"`
}

type batchSummaryStudentScore struct {
	Label            string   `json:"label"`
	TotalScore       *float64 `json:"totalScore"`
	MaxScore         *float64 `json:"maxScore"`
	NeedsReviewCount int32    `json:"needsReviewCount"`
}

var batchSummaryModelSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"overview": map[string]any{"type": "string"},
		"weakQuestions": map[string]any{
			"type": "array",
			"items": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"questionNo": map[string]any{"type": "string"},
					"errorRate":  map[string]any{"type": "number"},
					"issue":      map[string]any{"type": "string"},
					"advice":     map[string]any{"type": "string"},
				},
				"required": []string{"questionNo", "issue", "advice"},
			},
		},
		"attentionStudents": map[string]any{
			"type": "array",
			"items": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"label":  map[string]any{"type": "string"},
					"reason": map[string]any{"type": "string"},
				},
				"required": []string{"label", "reason"},
			},
		},
		"teachingAdvice": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
	},
	"required": []string{"overview"},
}

// Route #2: POST /api/batches/{id}/summary
func (s *Service) handleBatchSummary(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	batchID, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var b sqlcgen.Batch
	var revision int64
	err = s.pool.QueryRow(r.Context(), "SELECT id,owner_id,title,input_revision FROM batches WHERE id=$1", batchID).Scan(&b.ID, &b.OwnerID, &b.Title, &revision)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, b.OwnerID); err != nil {
		return err
	}

	_, gate, err := ReadReportRows(r.Context(), s.pool, b.ID, b.OwnerID)
	if err != nil {
		return err
	}
	if !gate.CanGenerate {
		return errConflict("请先核清所有答卷并完成待处理的批改任务")
	}
	doneSubs, err := s.q.ListSubmissionsByBatchAndStatus(r.Context(), sqlcgen.ListSubmissionsByBatchAndStatusParams{
		BatchID: b.ID, Status: "done",
	})
	if err != nil {
		return err
	}
	if len(doneSubs) == 0 {
		return errConflict("请等待至少 1 份答卷批改完成后再生成全班讲评总结")
	}

	modelCfg, err := ResolveModelConfig(r.Context(), s.q, s.box, b.OwnerID, "", "helper", true)
	if err != nil {
		return s.mapAIError(r.Context(), r.Context(), err, "生成全班讲评总结超时，请重试")
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	type qAcc struct {
		questionNo string
		hasSlot    bool
		orderIdx   int32
		attempts   int
		sum        float64
		maxSum     float64
		wrong      int
		comments   []string
	}
	qMap := make(map[string]*qAcc)
	var totalScoreSum float64
	scoredSubCount := 0
	var maxScoreRef *float64
	stuScores := make([]batchSummaryStudentScore, 0, len(doneSubs))

	allBatchRoster := loadBatchRosterForRedaction(r.Context(), s.pool, b.ID)
	anonymizer := newBatchStudentAnonymizer(r.Context(), s.q, doneSubs, allBatchRoster...)
	for _, sub := range doneSubs {
		if sub.TotalScore != nil {
			totalScoreSum += *sub.TotalScore
			scoredSubCount++
		}
		if sub.MaxScore != nil {
			v := *sub.MaxScore
			maxScoreRef = &v
		}
		stuScores = append(stuScores, batchSummaryStudentScore{
			Label: anonymizer.AliasFor(sub.ID), TotalScore: sub.TotalScore, MaxScore: sub.MaxScore, NeedsReviewCount: sub.NeedsReviewCount,
		})
		qrs, err := s.q.ListQuestionResultsBySubmissionID(r.Context(), sub.ID)
		if err != nil {
			return err
		}
		for _, qr := range qrs {
			slotID := firstNonEmpty(derefStr(qr.PaperItemID), derefStr(qr.PaperQuestionID))
			key := ReportQuestionNo(qr.QuestionNo)
			if slotID != "" {
				key = "slot:" + slotID
			}
			acc, ok := qMap[key]
			if !ok {
				acc = &qAcc{questionNo: qr.QuestionNo, hasSlot: slotID != "", orderIdx: qr.OrderIndex}
				qMap[key] = acc
			} else if qr.OrderIndex < acc.orderIdx {
				acc.orderIdx = qr.OrderIndex
			}
			acc.attempts++
			if qr.Score != nil {
				acc.sum += *qr.Score
			}
			acc.maxSum += qr.MaxScore
			if isWrongVerdict(qr.Verdict) {
				acc.wrong++
				if strings.TrimSpace(qr.Comment) != "" && len(acc.comments) < 4 {
					acc.comments = append(acc.comments, TruncateRunes(anonymizer.RedactText(qr.Comment), 120))
				}
			}
		}
	}
	// Sort studentScores by anonymized alias so submission order does not leak original roster order.
	sort.Slice(stuScores, func(i, j int) bool { return stuScores[i].Label < stuScores[j].Label })

	type qStatWithOrder struct {
		stat     batchSummaryQuestionStat
		hasSlot  bool
		orderIdx int32
	}
	orderedStats := make([]qStatWithOrder, 0, len(qMap))
	for _, acc := range qMap {
		denom := float64(max(1, acc.attempts))
		comments := acc.comments
		if comments == nil {
			comments = []string{}
		}
		orderedStats = append(orderedStats, qStatWithOrder{
			hasSlot:  acc.hasSlot,
			orderIdx: acc.orderIdx,
			stat: batchSummaryQuestionStat{
				QuestionNo:     acc.questionNo,
				Attempts:       acc.attempts,
				AvgScore:       RoundScore2(acc.sum / denom),
				MaxScore:       RoundScore2(acc.maxSum / denom),
				ErrorRate:      math.Round((float64(acc.wrong)/denom)*1000) / 1000,
				SampleComments: comments,
			},
		})
	}
	sort.Slice(orderedStats, func(i, j int) bool {
		if orderedStats[i].hasSlot && orderedStats[j].hasSlot && orderedStats[i].orderIdx != orderedStats[j].orderIdx {
			return orderedStats[i].orderIdx < orderedStats[j].orderIdx
		}
		if cmp := CompareQuestionNos(orderedStats[i].stat.QuestionNo, orderedStats[j].stat.QuestionNo); cmp != 0 {
			return cmp < 0
		}
		return orderedStats[i].orderIdx < orderedStats[j].orderIdx
	})
	noCounts := make(map[string]int, len(orderedStats))
	for _, it := range orderedStats {
		noCounts[ReportQuestionNo(it.stat.QuestionNo)]++
	}
	noSeen := make(map[string]int, len(orderedStats))
	qStats := make([]batchSummaryQuestionStat, len(orderedStats))
	for i, it := range orderedStats {
		nk := ReportQuestionNo(it.stat.QuestionNo)
		noSeen[nk]++
		if noCounts[nk] > 1 && noSeen[nk] > 1 {
			it.stat.QuestionNo = fmt.Sprintf("M%d-%s", noSeen[nk], it.stat.QuestionNo)
		}
		qStats[i] = it.stat
	}

	var avgScore *float64
	if scoredSubCount > 0 {
		v := RoundScore2(totalScoreSum / float64(scoredSubCount))
		avgScore = &v
	}
	payload := batchSummaryInputPayload{
		BatchTitle: anonymizer.RedactText(b.Title), DoneCount: len(doneSubs), AverageScore: avgScore, MaxScore: maxScoreRef,
		QuestionStats: qStats, StudentScores: stuScores,
	}

	sysPrompt := strings.Join([]string{
		"你是资深中学数学教研员。请基于本次全班阅卷聚合数据（学生已匿名化为「学生1」「学生2」等代号），生成简洁、务实、可直接用于课堂讲评的结构化总结：",
		"1. overview：2–4 句整体考情综述（均分、分化程度、共性优势与短板）；",
		"2. weakQuestions：挑选最需重点讲评的 3–6 道高失分题，写清题号、errorRate（0..1）、典型错因 issue 和针对性讲评切入点 advice；",
		"3. attentionStudents：列出得分偏低或存疑题偏多、需要个别辅导的学生匿名代号 label（原样使用输入中的学生代号）及原因（最多 8 人）；",
		"4. teachingAdvice：给出 3–5 条可落地的下节课讲评与变式巩固建议。",
		"数据如下（JSON）：",
		serializeBoundedBatchSummary(payload, 24000),
		"完成后调用 submit_result 提交结果。",
	}, "\n")

	opCtx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	runRes, err := runAsk(opCtx, s.askOverride, s.engine, agent.RunRequest{
		Config: *modelCfg, SystemPrompt: sysPrompt, OutputSchema: batchSummaryModelSchema,
		MaxThinking: "medium", MaxTokens: 4096, MaxTurns: 3,
		OnMeta: func(m agent.AIMeta) { s.bridge.RecordAuxUsage(b.OwnerID, m) },
		Validate: func(raw any) (any, error) {
			rawBytes, merr := json.Marshal(raw)
			if merr != nil {
				return nil, merr
			}
			var parsed BatchAISummary
			if uerr := json.Unmarshal(rawBytes, &parsed); uerr != nil || strings.TrimSpace(parsed.Overview) == "" {
				return nil, errors.New("讲评总结 overview 不能为空")
			}
			if parsed.WeakQuestions == nil {
				parsed.WeakQuestions = []batchSummaryWeakQ{}
			}
			if parsed.AttentionStudents == nil {
				parsed.AttentionStudents = []batchSummaryAttentionStu{}
			}
			if parsed.TeachingAdvice == nil {
				parsed.TeachingAdvice = []string{}
			}
			return parsed, nil
		},
	})
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "生成全班讲评总结超时，请重试")
	}
	summary, ok := runRes.Data.(BatchAISummary)
	if !ok {
		return errBadGateway("AI 未返回有效的讲评总结，请重试")
	}
	anonymizer.RestoreSummary(&summary)
	summary.GeneratedAt = FormatISOTime(s.now())

	tag, err := s.pool.Exec(r.Context(), `UPDATE batches SET ai_summary=$1,ai_summary_revision=$2
 WHERE id=$3 AND owner_id=$4 AND input_revision=$2`, mustMarshalNoEscape(summary), revision, b.ID, b.OwnerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errConflict("批次判分已更新，请重新生成总结")
	}
	s.bridge.WriteJSON(w, http.StatusOK, summary)
	return nil
}

func serializeBoundedBatchSummary(in batchSummaryInputPayload, maxChars int) string {
	full := string(mustMarshalNoEscape(in))
	if len(full) <= maxChars {
		return full
	}
	qs := append([]batchSummaryQuestionStat(nil), in.QuestionStats...)
	sort.Slice(qs, func(i, j int) bool { return qs[i].ErrorRate > qs[j].ErrorRate })
	if len(qs) > 40 {
		qs = qs[:40]
	}
	for i := range qs {
		if len(qs[i].SampleComments) > 2 {
			qs[i].SampleComments = qs[i].SampleComments[:2]
		}
		for j := range qs[i].SampleComments {
			qs[i].SampleComments[j] = TruncateRunes(qs[i].SampleComments[j], 80)
		}
	}
	stus := append([]batchSummaryStudentScore(nil), in.StudentScores...)
	sort.Slice(stus, func(i, j int) bool {
		if stus[i].NeedsReviewCount != stus[j].NeedsReviewCount {
			return stus[i].NeedsReviewCount > stus[j].NeedsReviewCount
		}
		si, sj := math.Inf(1), math.Inf(1)
		if stus[i].TotalScore != nil {
			si = *stus[i].TotalScore
		}
		if stus[j].TotalScore != nil {
			sj = *stus[j].TotalScore
		}
		return si < sj
	})
	if len(stus) > 60 {
		stus = stus[:60]
	}
	compact := in
	compact.QuestionStats, compact.StudentScores = qs, stus
	if b := string(mustMarshalNoEscape(compact)); len(b) <= maxChars {
		return b
	}
	if len(qs) > 20 {
		qs = qs[:20]
	}
	for i := range qs {
		qs[i].SampleComments = []string{}
	}
	if len(stus) > 25 {
		stus = stus[:25]
	}
	compact.QuestionStats, compact.StudentScores = qs, stus
	return string(mustMarshalNoEscape(compact))
}
