package grading

import (
	"context"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func checkBatchNotPublishedOrReturnedTx(ctx context.Context, tx pgx.Tx, live sqlcgen.Batch, pubMsg, retMsg string) error {
	if live.Published {
		return errConflict(pubMsg)
	}
	var hasReturned bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM assignments a
		JOIN assignment_submissions asub ON asub.assignment_id = a.id
		WHERE a.batch_id = $1 AND asub.state = 'returned'
	)`, live.ID).Scan(&hasReturned); err != nil {
		return err
	}
	if hasReturned {
		return errConflict(retMsg)
	}
	return nil
}

func validatePublishBatchTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.Batch,
	req publishPatchReq,
) (pub, show bool, err error) {
	online, err := isBatchOnlineTx(ctx, tx, live.ID)
	if err != nil {
		return false, false, err
	}
	if online {
		return false, false, errConflict("在线作业请通过作业收发流程发还成绩，不支持直接切换离线发布状态")
	}
	pub = live.Published
	if req.Published.Set {
		pub = req.Published.Value
	}
	if pub && (!live.Published || req.Published.Set) {
		subs, sErr := qtx.ListSubmissionsByBatchID(ctx, live.ID)
		if sErr != nil {
			return false, false, sErr
		}
		if len(subs) == 0 {
			return false, false, errConflict("当前批次尚无答卷，无法发布成绩")
		}
		if !live.Published {
			_, gate, gErr := grader.ReadReportRows(ctx, tx, live.ID, live.OwnerID)
			if gErr != nil {
				return false, false, gErr
			}
			if !gate.CanGenerate {
				return false, false, errConflict("当前批次仍有待复核、未完成或缺失结果的答卷，请先核清后再发布成绩")
			}
		}
	}
	show = live.ShowAnswers
	if req.ShowAnswers.Set {
		show = req.ShowAnswers.Value
	}
	return pub, show, nil
}

func validatePublishedClaimSubmissionSettledTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	live sqlcgen.Submission,
) error {
	const msg = "该答卷尚未核清或存在批改异常，请先核清后再绑定已发布批次学生"
	if live.Status != "done" || live.NeedsReviewCount != 0 {
		return errConflict(msg)
	}
	var hasAnomaly bool
	if err := tx.QueryRow(ctx, `
		SELECT COALESCE(jsonb_typeof(grading_anomalies) = 'array' AND jsonb_array_length(grading_anomalies) > 0, false)
		FROM submissions WHERE id = $1`, live.ID).Scan(&hasAnomaly); err != nil {
		return err
	}
	if hasAnomaly {
		return errConflict(msg)
	}
	var hasUnsettled bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM question_results r
			WHERE r.submission_id = $1
			  AND (r.status <> 'ok' OR r.score IS NULL OR r.verdict NOT IN ('correct','wrong','partial','blank') OR r.review_hold IS NOT NULL OR r.recheck->>'status' = 'pending')
		)`, live.ID).Scan(&hasUnsettled); err != nil {
		return err
	}
	if hasUnsettled {
		return errConflict(msg)
	}
	rows, err := q.ListQuestionResultsBySubmissionID(ctx, live.ID)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if qno.IsPlaceholderQuestionNo(r.QuestionNo) {
			return errConflict(msg)
		}
	}
	return nil
}

func hasUnverifiedAnalysisWarning(analysisLatex string, partsRaw []byte) bool {
	return domainpolicy.HasUnresolvedWarning(analysisLatex, partsRaw)
}

func hasMissingPaperTruthTx(ctx context.Context, tx pgx.Tx, paperID string) (bool, error) {
	var missingTruth bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM paper_items pi
			JOIN questions q ON q.id = pi.question_id
			WHERE pi.paper_id = $1
			  AND (
			    q.answer_source IN ('ai_generated', 'ai_unverified')
			    OR (
			      CASE WHEN jsonb_typeof(q.parts) = 'array' THEN jsonb_array_length(q.parts) ELSE 0 END = 0
			      AND q.answer_source = 'none'
			      AND btrim(q.answer_latex) = ''
			      AND btrim(q.analysis_latex) = ''
			      AND COALESCE(pi.rubric_override, q.rubric, '[]'::jsonb) = '[]'::jsonb
			    )
			    OR (
			      jsonb_typeof(q.parts) = 'array'
			      AND jsonb_array_length(q.parts) > 0
			      AND btrim(q.answer_latex) = ''
			      AND COALESCE(pi.rubric_override, q.rubric, '[]'::jsonb) = '[]'::jsonb
			      AND EXISTS (
			        SELECT 1 FROM jsonb_array_elements(q.parts) AS ep
			        WHERE btrim(coalesce(ep->>'answerLatex', '')) = ''
			          AND btrim(coalesce(ep->>'analysisLatex', '')) = ''
			          AND coalesce(CASE WHEN jsonb_typeof(ep->'rubric') = 'array' THEN ep->'rubric' END, '[]'::jsonb) = '[]'::jsonb
			      )
			    )
			  )
		)`, paperID).Scan(&missingTruth)
	return missingTruth, err
}

func lockOldDraftPaperQuestionsTx(ctx context.Context, qtx *sqlcgen.Queries, oldDraftID *string) (map[string]bool, error) {
	oldAutoDraftQIDs := make(map[string]bool)
	if oldDraftID == nil {
		return oldAutoDraftQIDs, nil
	}
	op, pErr := qtx.LockPaperByID(ctx, *oldDraftID)
	if pErr == nil && !isAutoDraftPaper(&op) {
		return nil, errConflict("当前批次已关联结构化试卷，请勿重复固化")
	}
	for _, qid := range collectPaperQuestionIDsTx(ctx, qtx, []string{*oldDraftID}) {
		oldAutoDraftQIDs[qid] = true
	}
	if len(oldAutoDraftQIDs) > 0 {
		qids := make([]string, 0, len(oldAutoDraftQIDs))
		for qid := range oldAutoDraftQIDs {
			qids = append(qids, qid)
		}
		if _, err := qtx.LockQuestionsByIDs(ctx, sortedStrings(qids)); err != nil {
			return nil, err
		}
	}
	return oldAutoDraftQIDs, nil
}
