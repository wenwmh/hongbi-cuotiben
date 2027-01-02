package grader

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

type ReportBlocker struct {
	SubmissionID            string  `json:"submissionId"`
	StudentID               *string `json:"studentId"`
	Label                   string  `json:"label"`
	ResultID                string  `json:"resultId"`
	QuestionNo              string  `json:"questionNo"`
	Reason                  string  `json:"reason"`
	State                   string  `json:"reviewState"`
	GradingAnomaliesVersion *string `json:"gradingAnomaliesVersion,omitempty"`
}
type ReportGate struct {
	CanGenerate bool            `json:"canGenerate"`
	Blockers    []ReportBlocker `json:"blockers"`
}

// Legacy papers sometimes store the same number as "第18题", "18." or
// "１８". Strip presentation marks only after normalizing width and spacing.
// Keep delimiters inside the number so 18.1 cannot satisfy 18.
func ReportQuestionNo(raw string) string {
	if s := qno.CanonicalSlotNo(raw); s != "" {
		return s
	}
	return qno.DisplayBareNo(raw)
}

// One statement snapshot for the gate and all denominators. Only parent rows
// count, irrespective of the number of child steps. Each tag counts once.
const reportRowsSQL = `
SELECT s.id,s.student_id,coalesce(nullif(u.display_name,''),s.label),coalesce(r.id,''),coalesce(r.question_no,''),
 CASE WHEN s.status<>'done' THEN s.status
      WHEN r.id IS NULL THEN 'missing_result'
      WHEN r.status='regrading' THEN 'regrading'
      WHEN r.status<>'ok' OR r.score IS NULL OR r.review_hold IS NOT NULL OR r.verdict NOT IN ('correct','wrong','partial','blank') OR r.recheck->>'status'='pending'
        THEN coalesce(r.review_hold,'pending')
      ELSE 'resolved' END,
 coalesce(r.verdict,''),coalesce(r.score,0),coalesce(r.max_score,0),coalesce(r.assessed_topics,q.knowledge_points,'[]'::jsonb),false AS expected,
 (r.paper_item_id IS NOT NULL OR r.paper_question_id IS NOT NULL) AS has_slot,
 coalesce(r.paper_item_id,r.paper_question_id,'') AS slot_id,
 coalesce(pi.order_index,r.order_index,0) AS slot_order,
 NULL::text AS anomalies_version
FROM submissions s
LEFT JOIN users u ON u.id=s.student_id
LEFT JOIN question_results r ON r.submission_id=s.id
LEFT JOIN paper_items pi ON pi.id=coalesce(r.paper_item_id,r.paper_question_id) AND pi.owner_id=$2
LEFT JOIN questions q ON q.id=coalesce(r.question_id,pi.question_id) AND q.owner_id=$2
WHERE s.batch_id=$1
UNION ALL
SELECT s.id,s.student_id,coalesce(nullif(u.display_name,''),s.label),'',pi.no,'missing_result','',0,0,'[]'::jsonb,true,true,pi.id,pi.order_index,NULL::text
FROM submissions s JOIN batches b ON b.id=s.batch_id
LEFT JOIN users u ON u.id=s.student_id
JOIN papers p ON p.id=b.paper_id AND p.owner_id=b.owner_id
JOIN paper_items pi ON pi.paper_id=p.id AND pi.owner_id=b.owner_id
WHERE s.batch_id=$1 AND s.status='done'
  AND (p.source_kind<>'draft' OR p.source_files<>'[]'::jsonb OR b.draft_standard->>'status'='ready')
  AND NOT EXISTS (
 SELECT 1 FROM question_results r WHERE r.submission_id=s.id
 AND coalesce(r.paper_item_id,r.paper_question_id)=pi.id)
UNION ALL
SELECT s.id,s.student_id,coalesce(nullif(u.display_name,''),s.label),'','','anomaly_pending','',0,0,'[]'::jsonb,false,true,'',0,s.grading_anomalies_version
FROM submissions s
LEFT JOIN users u ON u.id=s.student_id
WHERE s.batch_id=$1
  AND CASE WHEN jsonb_typeof(s.grading_anomalies)='array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END > 0
ORDER BY 1,expected,slot_order,5,4`

type ReportRow struct {
	ReportBlocker
	SlotID          string
	SlotOrder       int32
	NormalizedNo    string
	Verdict         string
	Score, MaxScore float64
	Tags            []string
}

func reportReason(state string) string {
	switch state {
	case "regrading":
		return "正在重新批阅或补复核"
	case "missing_result":
		return "缺少判分结果"
	case "anomaly_pending":
		return "存在越界或重复题号异常待核实"
	case "retake_requested":
		return "等待补拍"
	case "deferred":
		return "已暂挂"
	case "pending":
		return "待人工核对"
	case "failed":
		return "批改失败，请重试"
	case "queued":
		return "等待批改"
	default:
		return "答卷尚未完成批改"
	}
}

// ReadReportRows applies the same gate to the immediate report and the AI summary.
func ReadReportRows(ctx context.Context, db sqlcgen.DBTX, batchID, ownerID string) ([]ReportRow, ReportGate, error) {
	gate := ReportGate{Blockers: []ReportBlocker{}}
	rows, err := db.Query(ctx, reportRowsSQL, batchID, ownerID)
	if err != nil {
		return nil, gate, err
	}
	defer rows.Close()
	var settled []ReportRow
	// Actual results precede unmatched paper slots within each submission.
	// Never let another student's answer suppress a missing slot.
	var submission string
	unslottedNumbers := map[string]bool{}
	for rows.Next() {
		var item ReportBlocker
		var verdict, slotID string
		var slotOrder int32
		var score, maxScore float64
		var expected, hasSlot bool
		var tags []string
		if err := rows.Scan(&item.SubmissionID, &item.StudentID, &item.Label, &item.ResultID, &item.QuestionNo, &item.State, &verdict, &score, &maxScore, &tags, &expected, &hasSlot, &slotID, &slotOrder, &item.GradingAnomaliesVersion); err != nil {
			return nil, gate, err
		}
		if item.SubmissionID != submission {
			submission = item.SubmissionID
			clear(unslottedNumbers)
		}
		no := ReportQuestionNo(item.QuestionNo)
		isPlaceholder := !expected && item.ResultID != "" && IsPlaceholderQuestionNo(item.QuestionNo)
		if expected && unslottedNumbers[no] {
			continue
		}
		if !expected && item.ResultID != "" && !hasSlot && !isPlaceholder {
			unslottedNumbers[no] = true
		}
		if isPlaceholder && item.State == "resolved" {
			item.State = "pending"
			item.Reason = "题号无法识别，请人工核对"
			gate.Blockers = append(gate.Blockers, item)
			continue
		}
		if item.State != "resolved" {
			item.Reason = reportReason(item.State)
			gate.Blockers = append(gate.Blockers, item)
			continue
		}

		settled = append(settled, ReportRow{item, slotID, slotOrder, no, verdict, score, maxScore, tags})
	}
	if err := rows.Err(); err != nil {
		return nil, gate, err
	}
	if len(settled) == 0 && len(gate.Blockers) == 0 {
		gate.Blockers = append(gate.Blockers, ReportBlocker{State: "empty", Reason: "请先上传答卷", Label: "批次暂无答卷"})
	}
	gate.CanGenerate = len(gate.Blockers) == 0
	return settled, gate, nil
}
