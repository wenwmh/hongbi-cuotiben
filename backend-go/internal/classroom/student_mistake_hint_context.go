package classroom

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type studentHintContext struct {
	title         string
	stemLatex     string
	wrongLatex    string
	secretAnswers []string
}

func (s *Service) loadStudentHintContext(ctx context.Context, studentID string, m sqlcgen.GetMistakeLiteByIDRow) (studentHintContext, error) {
	var rawHist []byte
	var mPQID *string
	if err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(history_result_ids, '[]'::jsonb), paper_question_id FROM mistakes WHERE id = $1 AND owner_id = $2`,
		m.ID, studentID,
	).Scan(&rawHist, &mPQID); err != nil {
		if db.IsNotFound(err) {
			return studentHintContext{}, errNotFound("记录不存在")
		}
		return studentHintContext{}, err
	}

	var histIDs []string
	_ = json.Unmarshal(rawHist, &histIDs)
	var candResIDs []string
	seenRes := make(map[string]bool)
	addResID := func(v string) {
		v = strings.TrimSpace(v)
		if v != "" && !seenRes[v] {
			seenRes[v] = true
			candResIDs = append(candResIDs, v)
		}
	}
	if m.QuestionResultID != nil {
		addResID(*m.QuestionResultID)
	}
	for i := len(histIDs) - 1; i >= 0; i-- {
		addResID(histIDs[i])
	}

	var secrets []string
	var visibleQID, visibleQNo string
	var visibleDraft []byte
	if len(candResIDs) > 0 {
		rows, qErr := s.pool.Query(ctx, `
			SELECT
			  qr.id,
			  COALESCE(
			    s.id IS NOT NULL AND b.id IS NOT NULL AND b.published IS TRUE
                AND (b.class_id IS NULL OR EXISTS (
                  SELECT 1 FROM memberships m WHERE m.class_id = b.class_id AND m.student_id = $1
                ))
			    AND (a.id IS NULL OR (asub.state = 'returned' AND asub.submission_id = s.id)),
			    false
			  ) AS can_view,
			  COALESCE(qr.question_id, pi.question_id, ''),
			  COALESCE(qr.question_no, ''),
			  b.draft_standard
			FROM question_results qr
			LEFT JOIN submissions s ON s.id = qr.submission_id AND s.student_id = $1
			LEFT JOIN batches b ON b.id = s.batch_id
			LEFT JOIN assignments a ON a.batch_id = b.id
			LEFT JOIN assignment_submissions asub ON asub.assignment_id = a.id AND asub.student_id = $1
			LEFT JOIN paper_items pi ON pi.id = COALESCE(qr.paper_question_id, qr.paper_item_id)
			WHERE qr.id = ANY($2::text[])`,
			studentID, candResIDs,
		)
		if qErr != nil {
			return studentHintContext{}, qErr
		}
		type qrVis struct {
			canView bool
			qID     string
			qNo     string
			draft   []byte
		}
		byID := make(map[string]qrVis, len(candResIDs))
		for rows.Next() {
			var id string
			var item qrVis
			if sErr := rows.Scan(&id, &item.canView, &item.qID, &item.qNo, &item.draft); sErr != nil {
				rows.Close()
				return studentHintContext{}, sErr
			}
			byID[id] = item
		}
		rows.Close()
		if rErr := rows.Err(); rErr != nil {
			return studentHintContext{}, rErr
		}

		foundVisible := false
		for _, rid := range candResIDs {
			if item, ok := byID[rid]; ok && item.canView {
				foundVisible = true
				visibleQID = item.qID
				visibleQNo = item.qNo
				visibleDraft = item.draft
				break
			}
		}
		if !foundVisible {
			allowedViaOther, oErr := s.canStudentReadPoolQuestionViaOtherBatch(ctx, studentID, deref(m.QuestionID), m.ID)
			if oErr != nil {
				return studentHintContext{}, oErr
			}
			if !allowedViaOther {
				return studentHintContext{}, errForbidden("作业尚未发还，暂不可获取 AI 启发提示")
			}
		}
	}

	views, err := s.queryStudentMistakes(ctx, studentMistakeQueryFilter{
		StudentID: studentID,
		MistakeID: m.ID,
	})
	if err != nil || len(views) == 0 {
		return studentHintContext{}, firstErr(err, errNotFound("记录不存在"))
	}
	view := views[0]
	if len(candResIDs) == 0 && mPQID != nil && *mPQID != "" && view.Source == nil {
		return studentHintContext{}, errForbidden("作业尚未发还，暂不可获取 AI 启发提示")
	}

	lookupQID := firstNonEmpty(deref(view.QuestionID), visibleQID, deref(m.QuestionID))
	if lookupQID != "" {
		var ans string
		var rawParts []byte
		qErr := s.pool.QueryRow(ctx, `SELECT answer_latex, parts FROM questions WHERE id = $1`, lookupQID).Scan(&ans, &rawParts)
		if qErr != nil && !db.IsNotFound(qErr) {
			return studentHintContext{}, qErr
		}
		if qErr == nil {
			if strings.TrimSpace(ans) != "" {
				secrets = append(secrets, strings.TrimSpace(ans))
			}
			var parts []struct {
				AnswerLatex string `json:"answerLatex"`
			}
			if json.Unmarshal(rawParts, &parts) == nil {
				for _, pt := range parts {
					if strings.TrimSpace(pt.AnswerLatex) != "" {
						secrets = append(secrets, strings.TrimSpace(pt.AnswerLatex))
					}
				}
			}
		}
	}
	if len(visibleDraft) > 0 && visibleQNo != "" {
		if ds := parseDraftStandard(visibleDraft); ds != nil {
			normNo := normalizeQuestionNo(visibleQNo)
			for _, dq := range ds.Questions {
				if normalizeQuestionNo(dq.No) == normNo && strings.TrimSpace(dq.AnswerLatex) != "" {
					secrets = append(secrets, strings.TrimSpace(dq.AnswerLatex))
				}
			}
		}
	}

	return studentHintContext{
		title:         view.Title,
		stemLatex:     view.StemLatex,
		wrongLatex:    view.StudentWrongLatex,
		secretAnswers: secrets,
	}, nil
}
