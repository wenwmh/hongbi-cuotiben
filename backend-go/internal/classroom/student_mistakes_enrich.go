package classroom

import (
	"context"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

type studentMistakeQueryFilter struct {
	StudentID        string
	HasFavorite      bool
	Favorite         bool
	HasCorrected     bool
	Corrected        bool
	HasIDs           bool
	IDs              []string
	MistakeID        string
	QuestionResultID string
}

const studentMistakes6CTEBaseSQL = `
WITH base AS (
  SELECT
    m.id, m.attempt_count, m.title, m.question_result_id, m.paper_question_id, m.question_id AS m_qid,
    m.stem_latex AS m_stem, m.student_wrong_latex, m.analysis_latex AS m_analysis,
    m.figure_svg AS m_fig_svg, m.figure_image_key AS m_fig_key, m.figure_mode AS m_fig_mode,
    m.favorite, m.mastered, m.corrections, m.created_at, m.updated_at,
    qr.id AS qr_id, qr.question_no, qr.page AS qr_page, qr.wrong_excerpt_latex, qr.comment AS qr_comment,
    qr.answer_slice_key, qr.updated_at AS qr_updated_at,
    COALESCE(
      qr.id IS NOT NULL
      AND (qr.answer_slice_key IS NOT NULL OR (CASE WHEN jsonb_typeof(qr.answer_regions) = 'array' THEN jsonb_array_length(qr.answer_regions) ELSE 0 END) > 0 OR qr.anchor_y IS NOT NULL),
      false
    ) AS has_slice_evidence,
    CASE
      WHEN qr.id IS NULL THEN NULL
      WHEN qr.question_id IS NOT NULL THEN qr.question_id
      WHEN hist.distinct_qids = 1 THEN hist.sole_qid
      ELSE NULL
    END AS eff_qr_qid,
    CASE
      WHEN qr.id IS NULL THEN NULL
      WHEN qr.question_id IS NULL AND hist.distinct_qids > 1 THEN NULL
      ELSE qr.paper_question_id
    END AS eff_qr_pq_id,
    CASE
      WHEN qr.id IS NULL THEN NULL
      WHEN qr.question_id IS NULL AND hist.distinct_qids > 1 THEN NULL
      ELSE qr.paper_item_id
    END AS eff_qr_pi_id,
    s.id AS sub_id,
    b.id AS batch_id, b.owner_id AS batch_owner_id, b.title AS batch_title,
    b.paper_id AS batch_paper_id, b.published AS batch_published, b.show_answers AS batch_show_answers,
    b.draft_standard AS batch_draft_standard,
    (b.class_id IS NULL OR EXISTS (
      SELECT 1 FROM memberships mem WHERE mem.class_id = b.class_id AND mem.student_id = $1
    )) AND (a.id IS NULL OR (a.class_id = b.class_id AND a.owner_id = b.owner_id)) AS current_member,
    jsonb_array_length(COALESCE(m.history_result_ids, '[]'::jsonb)) > 0 AS has_history,
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(
        COALESCE(CASE WHEN jsonb_typeof(m.history_result_ids) = 'array' THEN m.history_result_ids END, '[]'::jsonb)
        || CASE WHEN m.question_result_id IS NOT NULL THEN jsonb_build_array(m.question_result_id) ELSE '[]'::jsonb END
      ) AS h(rid)
      JOIN question_results hr ON hr.id = h.rid
      JOIN submissions hs ON hs.id = hr.submission_id
      JOIN batches hb ON hb.id = hs.batch_id
    ) AS has_linked_batch,
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(
        COALESCE(CASE WHEN jsonb_typeof(m.history_result_ids) = 'array' THEN m.history_result_ids END, '[]'::jsonb)
        || CASE WHEN m.question_result_id IS NOT NULL THEN jsonb_build_array(m.question_result_id) ELSE '[]'::jsonb END
      ) AS h(rid)
      JOIN question_results hr ON hr.id = h.rid
      JOIN submissions hs ON hs.id = hr.submission_id AND hs.student_id = $1
      JOIN batches hb ON hb.id = hs.batch_id
      LEFT JOIN assignments ha ON ha.batch_id = hb.id
      LEFT JOIN assignment_submissions hasub ON hasub.assignment_id = ha.id AND hasub.student_id = $1
      WHERE hb.published IS TRUE
        AND (ha.id IS NULL OR (hasub.state = 'returned' AND hasub.submission_id = hs.id))
    ) AS has_released_batch,
    COALESCE(
      b.id IS NOT NULL AND b.paper_id IS NOT NULL
      AND NOT COALESCE(p.id IS NOT NULL AND p.source_kind = 'draft' AND (CASE WHEN jsonb_typeof(p.source_files) = 'array' THEN jsonb_array_length(p.source_files) ELSE 0 END) = 0, false),
      false
    ) AS batch_has_formal_paper,
    a.id AS asgn_id, a.title AS asgn_title,
    c.id AS class_id, c.name AS class_name,
    asub.state AS my_as_state, asub.submission_id AS my_as_sub_id
  FROM mistakes m
  LEFT JOIN question_results qr ON qr.id = m.question_result_id
  LEFT JOIN LATERAL (
    SELECT
      count(DISTINCT hm.question_id) FILTER (WHERE hm.question_id IS NOT NULL) AS distinct_qids,
      min(hm.question_id) FILTER (WHERE hm.question_id IS NOT NULL) AS sole_qid
    FROM mistakes hm
    WHERE hm.question_result_id = qr.id
  ) hist ON qr.id IS NOT NULL AND qr.question_id IS NULL
  LEFT JOIN submissions s ON s.id = qr.submission_id AND s.student_id = $1
  LEFT JOIN batches b ON b.id = s.batch_id
  LEFT JOIN papers p ON p.id = b.paper_id
  LEFT JOIN assignments a ON a.batch_id = b.id
  LEFT JOIN classes c ON c.id = a.class_id
  LEFT JOIN assignment_submissions asub ON asub.assignment_id = a.id AND asub.student_id = $1
  WHERE __WHERE_CLAUSE__
), joined AS (
  SELECT
    base.*,
    COALESCE(base.paper_question_id, base.eff_qr_pq_id, base.eff_qr_pi_id) AS slot_lookup_id,
    COALESCE(pi.id IS NOT NULL AND base.batch_owner_id IS NOT NULL AND pi.owner_id = base.batch_owner_id, false) AS slot_valid,
    pi.id AS pq_id, pi.question_id AS pq_qid, pq_q.pool_status AS pq_pool_status, pq_q.stem_latex AS pq_stem, pq_q.analysis_latex AS pq_analysis,
    pq_q.figure_svg AS pq_fig_svg, pq_q.figure_image_key AS pq_fig_key, pq_q.figure_mode AS pq_fig_mode,
    hongbi_apply_part_scores_override(pq_q.parts, pi.part_scores_override) AS pq_parts,
    pq_q.options_json AS pq_options_json, pq_q.structured_options AS pq_structured_options,
    pq_q.option_layout AS pq_option_layout, pq_q.figure_kind AS pq_figure_kind, pq_q.answer_source AS pq_answer_source,
    pq_q.kind AS pq_kind, pq_q.answer_latex AS pq_answer, COALESCE(pi.rubric_override, pq_q.rubric, '[]'::jsonb) AS pq_rubric
  FROM base
  LEFT JOIN paper_items pi
    ON pi.id = COALESCE(base.paper_question_id, base.eff_qr_pq_id, base.eff_qr_pi_id)
  LEFT JOIN questions pq_q
    ON pq_q.id = pi.question_id
), resolved AS (
  SELECT
    j.*,
    COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid, CASE WHEN j.slot_valid THEN j.pq_qid END) AS resolved_qid,
    COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid) AS hist_id,
    COALESCE(q.id IS NOT NULL AND (j.batch_id IS NULL OR (j.batch_owner_id IS NOT NULL AND q.owner_id = j.batch_owner_id)), false) AS pool_valid,
    q.id AS q_id, q.pool_status AS q_pool_status, q.stem_latex AS q_stem, q.analysis_latex AS q_analysis,
    q.figure_svg AS q_fig_svg, q.figure_image_key AS q_fig_key, q.figure_mode AS q_fig_mode,
    q.parts AS q_parts, q.options_json AS q_options_json, q.structured_options AS q_structured_options,
    q.option_layout AS q_option_layout, q.figure_kind AS q_figure_kind, q.answer_source AS q_answer_source,
    q.kind AS q_kind, q.answer_latex AS q_answer, COALESCE(q.rubric, '[]'::jsonb) AS q_rubric
  FROM joined j
  LEFT JOIN questions q
    ON q.id = COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid, CASE WHEN j.slot_valid THEN j.pq_qid END)
), flags AS (
  SELECT
    r.*,
    COALESCE(r.slot_valid IS TRUE AND (r.resolved_qid IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.resolved_qid)), false) AS pq_matched,
    COALESCE(r.slot_valid IS TRUE AND (r.hist_id IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.hist_id)), false) AS hist_matched,
    COALESCE(
      (r.hist_id IS NOT NULL AND r.m_qid IS NOT NULL AND r.hist_id <> r.m_qid)
      OR (
        r.m_qid IS NULL
        AND r.slot_valid IS TRUE
        AND NOT COALESCE(r.slot_valid IS TRUE AND (r.hist_id IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.hist_id)), false)
      ),
      false
    ) AS use_hist_source,
    COALESCE(
      r.qr_id IS NOT NULL AND r.sub_id IS NOT NULL AND r.batch_id IS NOT NULL
      AND r.batch_published IS TRUE AND r.current_member IS TRUE
      AND (r.asgn_id IS NULL OR COALESCE(r.my_as_state = 'returned' AND r.my_as_sub_id = r.sub_id, false)),
      false
    ) AS can_view_batch_result,
    COALESCE(
      r.batch_id IS NULL
      AND (r.has_history OR r.question_result_id IS NOT NULL OR r.paper_question_id IS NOT NULL OR r.m_qid IS NOT NULL),
      false
    ) AS is_orphaned,
    COALESCE(
      (
        COALESCE(r.slot_valid IS TRUE AND (r.resolved_qid IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.resolved_qid)), false)
        AND r.pq_pool_status IS NOT NULL AND r.pq_pool_status <> 'verified'
        AND COALESCE(r.pq_answer_source, '') NOT IN ('official', 'teacher')
      )
      OR (
        r.pool_valid IS TRUE
        AND r.q_pool_status IS NOT NULL AND r.q_pool_status <> 'verified'
        AND COALESCE(r.q_answer_source, '') NOT IN ('official', 'teacher')
      )
      OR (
        r.batch_id IS NOT NULL AND r.pool_valid IS NOT TRUE
        AND NOT COALESCE(r.slot_valid IS TRUE AND (r.resolved_qid IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.resolved_qid)), false)
        AND r.batch_draft_standard IS NOT NULL
      ),
      false
    ) AS is_unverified_ai
  FROM resolved r
), content AS (
  SELECT
    f.*,
    COALESCE(
      CASE
        WHEN f.batch_id IS NOT NULL THEN (f.can_view_batch_result IS TRUE AND f.batch_show_answers IS TRUE)
        ELSE (f.is_orphaned IS NOT TRUE)
      END,
      false
    ) AS show_answers,
    CASE
      WHEN NOT f.can_view_batch_result OR NOT f.use_hist_source THEN f.m_stem
      WHEN f.hist_matched IS TRUE THEN COALESCE(f.pq_stem, '')
      WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN COALESCE(f.q_stem, '')
      ELSE COALESCE(CASE WHEN f.sub_id IS NOT NULL THEN f.wrong_excerpt_latex END, '')
    END AS content_stem,
    CASE
      WHEN f.is_unverified_ai IS TRUE THEN ''
      WHEN f.use_hist_source IS NOT TRUE THEN f.m_analysis
      WHEN f.hist_matched IS TRUE AND NOT (f.pq_pool_status <> 'verified' AND COALESCE(f.pq_answer_source, '') NOT IN ('official', 'teacher')) THEN COALESCE(f.pq_analysis, '')
      WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id AND NOT (f.q_pool_status <> 'verified' AND COALESCE(f.q_answer_source, '') NOT IN ('official', 'teacher')) THEN COALESCE(f.q_analysis, '')
      ELSE ''
    END AS content_analysis,
    CASE
      WHEN f.use_hist_source IS NOT TRUE THEN f.m_fig_svg
      WHEN f.hist_matched IS TRUE THEN f.pq_fig_svg
      WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN f.q_fig_svg
      ELSE NULL
    END AS content_fig_svg,
    CASE
      WHEN f.use_hist_source IS NOT TRUE THEN (f.m_fig_key IS NOT NULL AND f.m_fig_key <> '')
      WHEN f.hist_matched IS TRUE THEN (f.pq_fig_key IS NOT NULL AND f.pq_fig_key <> '')
      WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN (f.q_fig_key IS NOT NULL AND f.q_fig_key <> '')
      ELSE false
    END AS has_figure_image,
    CASE
      WHEN f.use_hist_source IS NOT TRUE THEN COALESCE(NULLIF(f.m_fig_mode, ''), 'auto')
      WHEN f.hist_matched IS TRUE THEN COALESCE(NULLIF(f.pq_fig_mode, ''), 'auto')
      WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN COALESCE(NULLIF(f.q_fig_mode, ''), 'auto')
      ELSE 'auto'
    END AS content_fig_mode
  FROM flags f
)
SELECT
  c.id,
  c.resolved_qid AS question_id,
  c.attempt_count,
  c.title,
  COALESCE(c.content_stem, '') AS stem_latex,
  CASE WHEN c.pq_matched THEN c.pq_stem WHEN c.pool_valid THEN c.q_stem END AS live_stem,
  COALESCE(c.student_wrong_latex, '') AS student_wrong_latex,
  CASE
    WHEN c.show_answers IS NOT TRUE OR c.is_unverified_ai IS TRUE THEN ''
    WHEN c.batch_id IS NOT NULL AND c.qr_id IS NOT NULL THEN
      COALESCE(
        NULLIF(c.content_analysis, ''),
        NULLIF(CASE WHEN c.pq_matched IS TRUE AND NOT (c.pq_pool_status <> 'verified' AND COALESCE(c.pq_answer_source, '') NOT IN ('official', 'teacher')) THEN c.pq_analysis END, ''),
        NULLIF(CASE WHEN c.pool_valid IS TRUE AND NOT (c.q_pool_status <> 'verified' AND COALESCE(c.q_answer_source, '') NOT IN ('official', 'teacher')) THEN c.q_analysis END, ''),
        ''
      )
    ELSE
      COALESCE(
        NULLIF(c.content_analysis, ''),
        NULLIF(CASE WHEN c.pool_valid IS TRUE AND NOT (c.q_pool_status <> 'verified' AND COALESCE(c.q_answer_source, '') NOT IN ('official', 'teacher')) THEN c.q_analysis END, ''),
        ''
      )
  END AS base_analysis_latex,
  c.content_fig_svg AS figure_svg,
  c.has_figure_image,
  c.content_fig_mode AS figure_mode,
  COALESCE(CASE WHEN c.pq_matched AND (CASE WHEN jsonb_typeof(c.pq_parts) = 'array' THEN jsonb_array_length(c.pq_parts) ELSE 0 END) > 0 THEN c.pq_parts WHEN c.pool_valid AND jsonb_typeof(c.q_parts) = 'array' THEN c.q_parts END, '[]'::jsonb) AS parts,
  COALESCE(CASE WHEN c.pq_matched AND (CASE WHEN jsonb_typeof(c.pq_options_json) = 'array' THEN jsonb_array_length(c.pq_options_json) ELSE 0 END) > 0 THEN c.pq_options_json WHEN c.pool_valid AND jsonb_typeof(c.q_options_json) = 'array' THEN c.q_options_json END, '[]'::jsonb) AS options_json,
  COALESCE(CASE WHEN c.pq_matched AND (CASE WHEN jsonb_typeof(c.pq_structured_options) = 'array' THEN jsonb_array_length(c.pq_structured_options) ELSE 0 END) > 0 THEN c.pq_structured_options WHEN c.pool_valid AND jsonb_typeof(c.q_structured_options) = 'array' THEN c.q_structured_options END, '[]'::jsonb) AS structured_options,
  COALESCE(NULLIF(CASE WHEN c.pq_matched AND c.pq_option_layout <> 'auto' THEN c.pq_option_layout WHEN c.pool_valid THEN c.q_option_layout WHEN c.pq_matched THEN c.pq_option_layout END, ''), 'auto') AS option_layout,
  COALESCE(NULLIF(CASE WHEN c.pq_matched AND c.pq_figure_kind <> 'none' THEN c.pq_figure_kind WHEN c.pool_valid THEN c.q_figure_kind WHEN c.pq_matched THEN c.pq_figure_kind END, ''), 'none') AS figure_kind,
  COALESCE(NULLIF(CASE WHEN c.pq_matched AND c.pq_answer_source <> 'none' THEN c.pq_answer_source WHEN c.pool_valid THEN c.q_answer_source WHEN c.pq_matched THEN c.pq_answer_source END, ''), 'none') AS answer_source,
  c.can_view_batch_result, c.is_orphaned, c.is_unverified_ai,
  COALESCE(CASE WHEN c.pq_matched THEN c.pq_kind WHEN c.pool_valid THEN c.q_kind END, '') AS eff_kind,
  COALESCE(CASE WHEN c.pq_matched THEN c.pq_answer WHEN c.pool_valid THEN c.q_answer END, '') AS eff_answer,
  COALESCE(CASE WHEN c.pq_matched THEN c.pq_rubric WHEN c.pool_valid THEN c.q_rubric END, '[]'::jsonb) AS eff_rubric,
  CASE WHEN NOT c.pq_matched AND NOT c.pool_valid THEN c.batch_draft_standard END AS free_draft_standard,
  c.has_slice_evidence,
  c.answer_slice_key,
  c.qr_updated_at,
  c.favorite,
  c.mastered,
  COALESCE(c.corrections, '[]'::jsonb),
  c.show_answers,
  (c.qr_id IS NOT NULL AND c.sub_id IS NOT NULL AND c.batch_id IS NOT NULL) AS has_source,
  c.class_id,
  c.class_name,
  c.asgn_id,
  c.asgn_title,
  c.batch_title,
  c.qr_id,
  c.question_no,
  c.qr_page,
  c.created_at,
  c.updated_at
FROM content c
WHERE c.can_view_batch_result IS TRUE
   OR (CASE WHEN jsonb_typeof(c.corrections) = 'array' THEN jsonb_array_length(c.corrections) ELSE 0 END) > 0
   OR c.has_linked_batch IS NOT TRUE
   OR c.has_released_batch IS TRUE
ORDER BY c.updated_at DESC, c.id COLLATE "C" ASC`

// queryStudentMistakes executes the 6-CTE SQL pushdown query for student mistakes with anti-leak rules.
func (s *Service) queryStudentMistakes(ctx context.Context, filter studentMistakeQueryFilter) ([]StudentMistakeView, error) {
	if filter.HasIDs && len(filter.IDs) == 0 {
		return []StudentMistakeView{}, nil
	}
	args := []any{filter.StudentID}
	param := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	where := []string{"m.owner_id = $1"}
	if filter.HasFavorite {
		where = append(where, "m.favorite = "+param(filter.Favorite))
	}
	if filter.HasCorrected {
		where = append(where, "((CASE WHEN jsonb_typeof(m.corrections) = 'array' THEN jsonb_array_length(m.corrections) ELSE 0 END) > 0) = "+param(filter.Corrected))
	}
	if filter.HasIDs {
		where = append(where, "m.id = ANY("+param(uniqueStrings(filter.IDs))+"::text[])")
	}
	if filter.MistakeID != "" {
		where = append(where, "m.id = "+param(filter.MistakeID))
	}
	if filter.QuestionResultID != "" {
		p := param(filter.QuestionResultID)
		where = append(where, "(m.question_result_id = "+p+" OR m.history_result_ids @> jsonb_build_array("+p+"::text))")
	}

	sqlStr := strings.Replace(studentMistakes6CTEBaseSQL, "__WHERE_CLAUSE__", strings.Join(where, " AND "), 1)
	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []StudentMistakeView{}
	for rows.Next() {
		var (
			id, title, stem, wrongLatex, baseAnal string
			figMode, optLayout, figKind, ansSrc   string
			qID, figSvg, sliceKey, liveStem       *string
			clsID, clsName, asgnID, asgnTitle     *string
			batchTitle, qrID, qNo                 *string
			attemptCnt                            int32
			qrPage                                *int32
			hasFigImg, canViewRes, hasSliceEv     bool
			fav, mast, showAnswers, hasSource     bool
			rawParts, rawOpts, rawStruct, rawCorr []byte
			qrUpdatedAt                           *time.Time
			createdAt, updatedAt                  time.Time
		)
		var orphaned, isUnverifiedAI bool
		var effKind, effAnswer string
		var effRubric, rawDraft []byte
		if err := rows.Scan(
			&id, &qID, &attemptCnt, &title, &stem, &liveStem, &wrongLatex,
			&baseAnal, &figSvg, &hasFigImg, &figMode,
			&rawParts, &rawOpts, &rawStruct, &optLayout, &figKind, &ansSrc,
			&canViewRes, &orphaned, &isUnverifiedAI, &effKind, &effAnswer, &effRubric, &rawDraft, &hasSliceEv, &sliceKey, &qrUpdatedAt,
			&fav, &mast, &rawCorr, &showAnswers, &hasSource,
			&clsID, &clsName, &asgnID, &asgnTitle, &batchTitle, &qrID, &qNo, &qrPage,
			&createdAt, &updatedAt,
		); err != nil {
			return nil, err
		}

		if !canViewRes && (hasSource || orphaned) {
			// Retain personal text and corrections, never refill from a revoked source.
			srcEmpty := []byte("[]")
			rawParts, rawOpts, rawStruct = srcEmpty, srcEmpty, srcEmpty
			qID, figSvg, hasFigImg, hasSource = nil, nil, false, false
			figKind, ansSrc, optLayout, figMode = "none", "none", "auto", "auto"
		}
		// Options and parts come from the live question. Use its stem from
		// this same read, even when the saved mistake text predates an edit.
		if canViewRes && liveStem != nil && stem != *liveStem && (len(rawParts) > 2 || len(rawOpts) > 2 || len(rawStruct) > 2) {
			stem, figSvg, hasFigImg, figMode = *liveStem, nil, false, "auto"
		}
		if !showAnswers || figurepolicy.VectorOnly(figKind) {
			hasFigImg = false
		}
		anal := ""
		if showAnswers {
			anal = baseAnal
		}

		var sliceURL *string
		if showAnswers && canViewRes && hasSliceEv && qrID != nil && *qrID != "" {
			ver := deref(sliceKey)
			if ver == "" && qrUpdatedAt != nil {
				ver = formatTime(*qrUpdatedAt)
			}
			u := "/api/results/" + url.PathEscape(*qrID) + "/slice"
			if ver != "" {
				u += "?v=" + url.QueryEscape(ver)
			}
			sliceURL = &u
		}

		var src *StudentMistakeSource
		if hasSource && qrID != nil && *qrID != "" {
			aTitle := deref(batchTitle)
			if asgnTitle != nil {
				aTitle = *asgnTitle
			}
			var pageOut *int32
			if qrPage != nil && *qrPage >= 1 {
				pv := *qrPage
				pageOut = &pv
			}
			qidCopy := *qrID
			src = &StudentMistakeSource{
				ClassID: clsID, ClassName: deref(clsName), AssignmentID: asgnID,
				AssignmentTitle: aTitle, QuestionResultID: &qidCopy,
				QuestionNo: deref(qNo), Page: pageOut, ShowAnswers: showAnswers,
			}
		}

		maskOracle := shouldMaskStudentMistakeOracle(optLayout, rawOpts, rawStruct, effKind, effAnswer, effRubric, qNo, rawDraft)
		corrs := parseCorrections(rawCorr)
		corrViews := make([]StudentCorrectionView, len(corrs))
		for i, c := range corrs {
			corrViews[i] = StudentCorrectionView{
				Index: i, CreatedAt: c.CreatedAt, Answer: c.Answer, Note: c.Note,
				HasImage: deref(c.ImageKey) != "", ImageMime: c.ImageMime,
				AiReview: sanitizeCorrectionAiReviewForStudent(c.AiReview, showAnswers, maskOracle),
			}
		}

		out = append(out, StudentMistakeView{
			StemSource: "current_mistake",
			ID:         id, QuestionID: qID, AttemptCount: max(int32(1), attemptCnt),
			Title: title, StemLatex: stem, StudentWrongLatex: wrongLatex,
			AnalysisLatex: anal, FigureSvg: figSvg, HasFigureImage: hasFigImg, FigureMode: figMode,
			Parts: withoutFigureKeys(sanitizePartsForStudent(rawParts, showAnswers && !isUnverifiedAI)), OptionsJson: nonEmptyJSONArray(rawOpts),
			StructuredOptions: withoutFigureKeys(rawStruct), OptionLayout: optLayout,
			FigureKind: figKind, AnswerSource: ansSrc, AnswerSliceURL: sliceURL,
			Favorite: fav, Mastered: mast, CorrectionCount: len(corrs), Corrected: len(corrs) > 0,
			Corrections: corrViews, Source: src,
			CreatedAt: formatTime(createdAt), UpdatedAt: formatTime(updatedAt),
		})
	}
	return out, rows.Err()
}
