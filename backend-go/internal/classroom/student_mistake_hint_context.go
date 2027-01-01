package classroom

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

const (
	unitFocus   = "检查结果的单位及书写"
	formatFocus = "检查答题格式和书写完整性"
	domainFocus = "检查定义域、取值限制及验根"
)

var (
	unitIssue   = regexp.MustCompile("((漏|未|忘|少|缺|没有|补|需|应).{0,6}单位|单位.{0,5}(漏|未|缺|错误|不对|不规范|不完整))")
	formatIssue = regexp.MustCompile("((格式|书写|答语|答句|作答).{0,4}(不完整|不规范|缺失|错误|不全)|[漏未缺少补].{0,4}(答语|答句|答题格式|作答格式|书写规范|结论))")
	domainIssue = regexp.MustCompile("定义域|验根|增根|取值范围|取值限制|分母不为零")
)

// Only fixed teaching cues may cross into the prompt. A comment, step title
// or note can contain a worked solution, a private ID, or arbitrary text.
func hintFocus(comment, tag string, rawSteps []byte) string {
	var steps []struct {
		Step, Note      string
		Score, MaxScore *float64
	}
	var feedback strings.Builder
	feedback.WriteString(comment)
	if json.Unmarshal(rawSteps, &steps) == nil {
		for _, step := range steps {
			if step.Score != nil && step.MaxScore != nil && *step.Score < *step.MaxScore {
				feedback.WriteString("\n" + step.Note + "\n缺少" + step.Step)
			}
		}
	}
	text := feedback.String()
	switch {
	case unitIssue.MatchString(text):
		return unitFocus
	case formatIssue.MatchString(text):
		return formatFocus
	case domainIssue.MatchString(text):
		return domainFocus
	case tag == "reading":
		return "核对题意和作答要求"
	case tag == "calculation":
		return "检查计算过程和符号"
	case tag == "case_miss":
		return "检查分类讨论是否完整"
	case tag == "concept":
		return "检查概念和公式的适用条件"
	default:
		return ""
	}
}

type studentHintContext struct {
	title         string
	stemLatex     string
	wrongLatex    string
	focus         string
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
	var visibleQID, visibleQNo, focus, previousAnswer string
	var visibleDraft []byte
	if len(candResIDs) > 0 {
		rows, qErr := s.pool.Query(ctx, `
			SELECT r.id, COALESCE(r.question_id, pi.question_id, ''), r.question_no,
			       b.draft_standard, r.student_answer_latex, r.comment, COALESCE(r.error_tag, ''),
			       CASE WHEN r.step_scores_overridden THEN '[]'::jsonb ELSE r.step_scores END
			FROM question_results r
			JOIN submissions s ON s.id = r.submission_id AND s.student_id = $1
			JOIN batches b ON b.id = s.batch_id
			LEFT JOIN assignments a ON a.batch_id = b.id
			LEFT JOIN paper_items pi ON pi.id = COALESCE(r.paper_question_id, r.paper_item_id) AND pi.owner_id=b.owner_id
			WHERE r.id = ANY($2::text[]) AND `+history.ConfirmedMistakeSQL+history.StudentVisibilitySQL,
			studentID, candResIDs,
		)
		if qErr != nil {
			return studentHintContext{}, qErr
		}
		type qrVis struct {
			focus, answer string
			qID           string
			qNo           string
			draft         []byte
		}
		byID := make(map[string]qrVis, len(candResIDs))
		for rows.Next() {
			var id string
			var item qrVis
			var comment, tag string
			var steps []byte
			if sErr := rows.Scan(&id, &item.qID, &item.qNo, &item.draft, &item.answer, &comment, &tag, &steps); sErr != nil {
				rows.Close()
				return studentHintContext{}, sErr
			}
			item.focus = hintFocus(comment, tag, steps)
			byID[id] = item
		}
		rows.Close()
		if rErr := rows.Err(); rErr != nil {
			return studentHintContext{}, rErr
		}

		foundVisible := false
		for _, rid := range candResIDs {
			if item, ok := byID[rid]; ok {
				foundVisible = true
				focus, previousAnswer = item.focus, item.answer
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

	if len(candResIDs) == 0 {
		previousAnswer = view.StudentWrongLatex
	}
	// A student may already have written the correct numerical, boolean, or choice result.
	if focus == unitFocus || focus == formatFocus || studentAttemptRevealsSecret(previousAnswer, secrets) {
		previousAnswer = ""
	}
	return studentHintContext{
		focus:         focus,
		title:         view.Title,
		stemLatex:     view.StemLatex,
		wrongLatex:    previousAnswer,
		secretAnswers: secrets,
	}, nil
}

func studentAttemptRevealsSecret(attempt string, secrets []string) bool {
	if strings.TrimSpace(attempt) == "" || len(secrets) == 0 {
		return false
	}
	if leaksHiddenAnswer(attempt, secrets) {
		return true
	}
	attChoice, hasAttChoice := parsePureChoiceLetters(attempt)
	attBool, hasAttBool := parseBooleanAnswerValue(attempt)
	for _, sec := range secrets {
		if hasAttChoice {
			if secChoice, ok := parsePureChoiceLetters(sec); ok && attChoice == secChoice {
				return true
			}
		}
		if hasAttBool {
			if secBool, ok := parseBooleanAnswerValue(sec); ok && attBool == secBool {
				return true
			}
		}
		normSec := normalizeAnswerCheckText(sec)
		if normSec == "" {
			continue
		}
		for _, line := range strings.Split(strings.ReplaceAll(attempt, "\r\n", "\n"), "\n") {
			if normalizeAnswerCheckText(line) == normSec {
				return true
			}
		}
	}
	return false
}
