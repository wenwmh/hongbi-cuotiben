-- name: ListMistakeSourcesByResultIDs :many
SELECT
  qr.id AS question_result_id,
  qr.question_no,
  qr.page,
  qr.anchor_y,
  qr.answer_regions,
  qr.answer_slice_key,
  qr.paper_question_id AS qr_paper_question_id,
  qr.question_id AS qr_question_id,
  qr.paper_item_id AS qr_paper_item_id,
  qr.wrong_excerpt_latex,
  qr.updated_at AS qr_updated_at,
  s.id AS submission_id,
  s.label AS submission_label,
  s.student_id,
  b.id AS batch_id,
  b.title AS batch_title,
  b.owner_id AS batch_owner_id,
  b.class_id,
  COALESCE(c.name, '') AS class_name
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
LEFT JOIN classes c ON c.id = b.class_id
WHERE qr.id = ANY($1::text[])
  AND ($2::text = '' OR b.owner_id = $2::text);

-- name: ListHistoricalMistakeQIDsByResultIDs :many
SELECT owner_id, question_result_id, question_id
FROM mistakes
WHERE question_result_id = ANY($1::text[])
  AND question_id IS NOT NULL
  AND ($2::text = '' OR owner_id = $2::text);

-- name: ListPoolQuestionsByIDs :many
SELECT id, owner_id, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode,
       normalized_text, parts, options_json, structured_options, option_layout, figure_kind,
       answer_source, knowledge_points
FROM questions
WHERE id = ANY($1::text[]);

-- name: ListPaperQuestionsByIDs :many
SELECT id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
       stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode,
       normalized_text, parts, options_json, structured_options, option_layout,
       figure_kind, answer_source, knowledge_points
FROM paper_questions
WHERE id = ANY($1::text[]);

-- name: SearchNearestPaperQuestions :many
SELECT id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex,
       options_json, structured_options, option_layout, parts, answer_latex, analysis_latex,
       answer_source, figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
       figure_image_key, figure_mode, knowledge_points, rubric, normalized_text,
       (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space, created_at, updated_at
FROM paper_questions
WHERE owner_id = $1
  AND embedding IS NOT NULL
  AND ($2::text = '' OR embedding_space = $2::text)
ORDER BY embedding <=> $3::vector ASC, id COLLATE "C" ASC
LIMIT $4;

-- name: HasExternalEmbeddingProvider :one
SELECT EXISTS (
  SELECT 1
  FROM providers p
  JOIN users u ON u.id = p.owner_id
  WHERE u.disabled = false
    AND COALESCE(NULLIF(trim(p.embedding_model), ''), '') <> ''
    AND (
      p.owner_id = $1
      OR p.shared = true
      OR ($2::text <> '' AND p.id = $2::text)
    )
)::boolean AS has_external;

-- name: CanStudentReadPoolQuestionViaOtherBatch :one
SELECT EXISTS (
  SELECT 1
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  LEFT JOIN assignments a ON a.batch_id = b.id
  LEFT JOIN assignment_submissions asub ON asub.assignment_id = a.id AND asub.student_id = $1
  WHERE s.student_id = $1
    AND qr.question_id = $2
    AND b.published = true
    AND (a.id IS NULL OR (asub.state = 'returned' AND asub.submission_id = s.id))
    AND NOT EXISTS (
      SELECT 1 FROM mistakes m WHERE m.id = $3 AND (m.question_result_id = qr.id)
    )
)::boolean AS allowed;
