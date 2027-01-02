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
SELECT id, owner_id, pool_status, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode,
       normalized_text, parts, options_json, structured_options, option_layout, figure_kind,
       answer_source, knowledge_points
FROM questions
WHERE id = ANY($1::text[]);

-- name: ListPaperQuestionsByIDs :many
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
       q.pool_status, q.stem_latex, q.analysis_latex, q.figure_svg, q.figure_image_key, q.figure_mode,
       q.normalized_text, hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.options_json, q.structured_options, q.option_layout,
       q.figure_kind, q.answer_source, q.knowledge_points
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[]);

-- name: SearchNearestPaperQuestions :many
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.stem_latex,
       q.options_json, q.structured_options, q.option_layout,
       hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.answer_latex, q.analysis_latex,
       q.answer_source, q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
       q.figure_image_key, q.figure_mode, q.knowledge_points,
       COALESCE(pi.rubric_override, q.rubric) AS rubric, q.normalized_text,
       (q.embedding IS NOT NULL)::boolean AS has_embedding, q.embedding_space,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
JOIN mistakes m ON m.owner_id = pi.owner_id AND m.id = sqlc.arg(mistake_id)
WHERE pi.owner_id = sqlc.arg(owner_id) AND q.owner_id = pi.owner_id
  AND q.pool_status <> 'incomplete'
  AND ((m.stem_latex <> '' AND q.stem_latex = m.stem_latex)
       OR strpos(coalesce(nullif(q.normalized_text,''),q.stem_latex), sqlc.arg(needle)::text) > 0
       OR similarity(coalesce(nullif(q.normalized_text,''),q.stem_latex), sqlc.arg(needle)) >= 0.15
       OR CASE WHEN m.embedding_space = sqlc.arg(space)::text AND m.embedding_space <> ''
               AND q.embedding_space = m.embedding_space AND q.embedding IS NOT NULL AND m.embedding IS NOT NULL
               THEN 1-(q.embedding <=> m.embedding) >= 0.35 ELSE false END)
ORDER BY (q.stem_latex = m.stem_latex) DESC, GREATEST(
  similarity(coalesce(nullif(q.normalized_text,''),q.stem_latex),sqlc.arg(needle)),
  CASE WHEN m.embedding_space = sqlc.arg(space) AND m.embedding_space <> ''
            AND q.embedding_space = m.embedding_space AND q.embedding IS NOT NULL AND m.embedding IS NOT NULL
       THEN 1-(q.embedding <=> m.embedding) ELSE 0 END
) DESC, pi.id COLLATE "C" ASC
LIMIT 3;

-- name: HasExternalEmbeddingProvider :one
SELECT EXISTS (
  SELECT 1
  FROM providers p
  JOIN users u ON u.id = p.owner_id
  WHERE u.disabled = false
    AND COALESCE(NULLIF(trim(p.embedding_model), ''), '') <> ''
    AND (p.owner_id = $1 OR p.shared = true)
    AND ($2::text = '' OR p.id = $2::text)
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
    AND b.show_answers = true
    AND b.class_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM memberships mb WHERE mb.class_id = b.class_id AND mb.student_id = $1
    )
    AND (a.id IS NULL OR (asub.state = 'returned' AND asub.submission_id = s.id))
    AND NOT EXISTS (
      SELECT 1 FROM mistakes m WHERE m.id = $3 AND (m.question_result_id = qr.id)
    )
)::boolean AS allowed;
