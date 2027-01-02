-- name: ListMistakesByIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, attempt_count, history_result_ids,
  created_at, updated_at
FROM mistakes
WHERE id = ANY($1::text[]);

-- name: ListQuestionsByIDs :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score,
  has_answer_conflict, math_witness_status, is_placeholder_stem,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, created_at, updated_at
FROM questions
WHERE id = ANY($1::text[]);

-- name: ListPaperQuestionsByIDs :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.pool_status,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.diagram_spec,
  q.figure_svg, q.figure_tikz, q.figure_caption, q.figure_image_key, q.figure_mode,
  q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric, pi.created_at,
  GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[]);

-- name: ListQuestionResultsByIDs :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id,
  order_index, question_no, page, pages, anchor_y, verdict, score, max_score,
  status, student_answer_latex, selected_option, answer_regions,
  answer_slice_key, part_results, comment, wrong_excerpt_latex,
  student_steps, step_scores, step_scores_overridden, error_tag,
  teacher_overridden, review_hold, recheck, updated_at
FROM question_results
WHERE id = ANY($1::text[]);
