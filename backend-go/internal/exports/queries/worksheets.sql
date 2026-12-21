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
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, created_at, updated_at
FROM questions
WHERE id = ANY($1::text[]);

-- name: ListPaperQuestionsByIDs :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, created_at, updated_at
FROM paper_questions
WHERE id = ANY($1::text[]);

-- name: ListQuestionResultsByIDs :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id,
  order_index, question_no, page, pages, anchor_y, verdict, score, max_score,
  status, student_answer_latex, selected_option, answer_regions,
  answer_slice_key, part_results, comment, wrong_excerpt_latex,
  student_steps, step_scores, step_scores_overridden, error_tag,
  teacher_overridden, updated_at
FROM question_results
WHERE id = ANY($1::text[]);
