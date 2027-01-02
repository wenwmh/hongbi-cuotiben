package mistakesync

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
)

const lockLinkedMistakesSQL = `
SELECT
  m.id,
  m.owner_id,
  m.question_id,
  m.paper_question_id,
  m.question_result_id,
  m.analysis_latex,
  m.figure_svg,
  m.figure_image_key,
  m.figure_mode,
  m.normalized_text,
  m.updated_at,
  qr.question_id AS result_question_id,
  (b.id IS NOT NULL)::boolean AS has_batch,
  COALESCE(b.published, false)::boolean AS batch_published,
  COALESCE(b.show_answers, false)::boolean AS batch_show_answers,
  (mem.id IS NOT NULL)::boolean AS student_in_class,
  (a.id IS NOT NULL)::boolean AS has_assignment,
  (a.id IS NOT NULL AND asub.id IS NOT NULL AND asub.state = 'returned' AND asub.submission_id = s.id)::boolean AS assignment_returned
FROM mistakes m
LEFT JOIN question_results qr ON qr.id = m.question_result_id
LEFT JOIN submissions s ON s.id = qr.submission_id
LEFT JOIN batches b ON b.id = s.batch_id
LEFT JOIN memberships mem ON mem.class_id = b.class_id AND mem.student_id = m.owner_id
LEFT JOIN assignments a ON a.batch_id = b.id
LEFT JOIN assignment_submissions asub ON asub.assignment_id = a.id AND asub.student_id = m.owner_id
WHERE ($1::text <> '' AND m.question_id = $1)
   OR (COALESCE(cardinality($2::text[]), 0) > 0 AND m.paper_question_id = ANY($2::text[]))
ORDER BY m.id COLLATE "C" ASC
FOR UPDATE OF m
`

const updateMistakeFullSQL = `
UPDATE mistakes
SET
  question_id = $2,
  stem_latex = $3,
  analysis_latex = $4,
  figure_svg = $5,
  figure_image_key = $6,
  figure_mode = $7,
  normalized_text = $8,
  embedding = CASE
    WHEN $9::boolean THEN mistakes.embedding
    ELSE NULLIF($10::text, '')::vector
  END,
  embedding_space = CASE
    WHEN $9::boolean THEN mistakes.embedding_space
    ELSE $11
  END,
  updated_at = $12
WHERE id = $1
`

const updateMistakeFigureSQL = `
UPDATE mistakes
SET
  question_id = $2,
  analysis_latex = CASE WHEN $3::boolean THEN '' ELSE mistakes.analysis_latex END,
  figure_svg = $4,
  figure_image_key = $5,
  figure_mode = $6,
  updated_at = $7
WHERE id = $1
`

const touchMistakeSQL = `
UPDATE mistakes
SET
  question_id = $2,
  analysis_latex = CASE WHEN $3::boolean THEN '' ELSE mistakes.analysis_latex END,
  updated_at = $4
WHERE id = $1
`

// SyncLinkedQuestionMistakesTx locks all linked mistakes in strict COLLATE "C" order
// and synchronizes eligible teacher and released student rows while enforcing
// fork isolation, AI trust suppression, show_answers gates, and figure policies.
func SyncLinkedQuestionMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	p SyncQuestionParams,
) ([]string, error) {
	qid := strings.TrimSpace(p.QuestionID)
	pqIDs, pqSet := cleanPaperQuestionIDs(p.AffectedPaperQuestionIDs)
	if qid == "" && len(pqIDs) == 0 {
		return []string{}, nil
	}
	p.QuestionID = qid

	mode := p.Mode
	if mode == "" {
		mode = ModeFull
	}
	baseStamp := p.Now
	if baseStamp.IsZero() {
		baseStamp = time.Now().UTC().Truncate(time.Millisecond)
	}

	rows, err := lockLinkedMistakesTx(ctx, tx, qid, pqIDs)
	if err != nil {
		return nil, err
	}

	unverified := domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        p.PoolStatus,
		AnswerSource:      p.AnswerSource,
		HasAnswerConflict: p.HasAnswerConflict,
		MathWitnessStatus: p.MathWitnessStatus,
		IsPlaceholderStem: p.IsPlaceholderStem || (mode == ModeFull && domainpolicy.HasPlaceholderStem(p.StemLatex, "", p.PartsJSON)),
		AnalysisLatex:     p.AnalysisLatex,
		PartsJSON:         p.PartsJSON,
	})

	retiredSet := make(map[string]struct{})
	for _, m := range rows {
		if !shouldSyncMistakeRow(m, p, pqSet) {
			continue
		}
		var plan mistakeMutationPlan
		if m.OwnerID == p.TeacherOwnerID {
			plan = planTeacherMistakeUpdate(m, p, mode, unverified)
		} else {
			plan = planStudentMistakeUpdate(m, p, mode, unverified)
		}
		oldKey := strings.TrimSpace(derefStr(m.FigureImageKey))
		newKey := strings.TrimSpace(derefStr(plan.figureImageKey))
		if oldKey != "" && oldKey != newKey {
			retiredSet[oldKey] = struct{}{}
		}
		nextAt := monotonicUpdatedAt(m.UpdatedAt, baseStamp)
		if err := applyMistakeMutationTx(ctx, tx, m.ID, plan, nextAt); err != nil {
			return nil, err
		}
	}

	retired := make([]string, 0, len(retiredSet))
	for k := range retiredSet {
		retired = append(retired, k)
	}
	sort.Strings(retired)
	return retired, nil
}

func lockLinkedMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	questionID string,
	pqIDs []string,
) ([]lockedMistakeRow, error) {
	rows, err := tx.Query(ctx, lockLinkedMistakesSQL, questionID, pqIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]lockedMistakeRow, 0)
	for rows.Next() {
		var r lockedMistakeRow
		if err := rows.Scan(
			&r.ID,
			&r.OwnerID,
			&r.QuestionID,
			&r.PaperQuestionID,
			&r.QuestionResultID,
			&r.AnalysisLatex,
			&r.FigureSvg,
			&r.FigureImageKey,
			&r.FigureMode,
			&r.NormalizedText,
			&r.UpdatedAt,
			&r.ResultQuestionID,
			&r.HasBatch,
			&r.BatchPublished,
			&r.BatchShowAnswers,
			&r.StudentInClass,
			&r.HasAssignment,
			&r.AssignmentReturned,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func shouldSyncMistakeRow(
	m lockedMistakeRow,
	p SyncQuestionParams,
	affectedPQSet map[string]struct{},
) bool {
	qrQID := strings.TrimSpace(derefStr(m.ResultQuestionID))
	mQID := strings.TrimSpace(derefStr(m.QuestionID))
	if qrQID != "" && qrQID != p.QuestionID {
		return false
	}
	if mQID != "" && mQID != p.QuestionID {
		return false
	}
	if qrQID == "" && mQID == "" {
		pqID := strings.TrimSpace(derefStr(m.PaperQuestionID))
		if _, ok := affectedPQSet[pqID]; pqID == "" || !ok {
			return false
		}
	}

	if m.OwnerID == p.TeacherOwnerID {
		return true
	}
	if strings.TrimSpace(derefStr(m.QuestionResultID)) == "" || !m.HasBatch || !m.StudentInClass {
		return false
	}
	if m.HasAssignment {
		return m.AssignmentReturned
	}
	return m.BatchPublished
}

func applyMistakeMutationTx(
	ctx context.Context,
	tx pgx.Tx,
	mistakeID string,
	plan mistakeMutationPlan,
	updatedAt time.Time,
) error {
	switch plan.kind {
	case mutationFigureOnly:
		_, err := tx.Exec(
			ctx,
			updateMistakeFigureSQL,
			mistakeID,
			plan.nextQuestionID,
			plan.scrubAnalysis,
			plan.figureSvg,
			plan.figureImageKey,
			plan.figureMode,
			updatedAt,
		)
		return err
	case mutationTouchOnly:
		_, err := tx.Exec(
			ctx,
			touchMistakeSQL,
			mistakeID,
			plan.nextQuestionID,
			plan.scrubAnalysis,
			updatedAt,
		)
		return err
	default:
		_, err := tx.Exec(
			ctx,
			updateMistakeFullSQL,
			mistakeID,
			plan.nextQuestionID,
			plan.stemLatex,
			plan.analysisLatex,
			plan.figureSvg,
			plan.figureImageKey,
			plan.figureMode,
			plan.normalizedText,
			plan.preserveEmbed,
			plan.embedLiteral,
			plan.embedSpace,
			updatedAt,
		)
		return err
	}
}
