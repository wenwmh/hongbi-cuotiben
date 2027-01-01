-- name: GetClassOwnerByID :one
SELECT id, owner_id, name
FROM classes
WHERE id = $1;

-- name: GetMistakeByID :one
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE id = $1;

-- name: LockMistakeByID :one
SELECT
  m.id, m.owner_id, m.question_result_id, m.paper_question_id, m.question_id,
  m.title, m.stem_latex, m.student_wrong_latex, m.analysis_latex,
  m.figure_svg, m.figure_image_key, m.figure_mode, m.topic_ids,
  m.favorite, m.mastered, m.corrections, m.similar_items,
  m.attempt_count, m.history_result_ids, m.normalized_text,
  (m.embedding IS NOT NULL)::boolean AS has_embedding,
  m.embedding_space, m.created_at, m.updated_at,
  qr.question_id AS result_question_id
FROM mistakes m
LEFT JOIN question_results qr ON qr.id = m.question_result_id
WHERE m.id = $1
FOR UPDATE OF m;

-- name: LockMistakesByIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockTopicByID :one
SELECT id, owner_id, title
FROM topics
WHERE id = $1
FOR UPDATE;

-- name: GetTopicByID :one
SELECT id, owner_id, title
FROM topics
WHERE id = $1;

-- name: GetPaperQuestionByID :one
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, q.stem_latex, q.analysis_latex,
  q.figure_svg, q.figure_image_key, q.figure_mode, q.knowledge_points,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.options_json, q.structured_options, q.option_layout,
  q.figure_kind, q.answer_source
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: LockPaperQuestionKeyShareByID :one
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, q.pool_status, q.stem_latex, q.analysis_latex,
  q.figure_svg, q.figure_image_key, q.figure_mode, q.knowledge_points,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.options_json, q.structured_options, q.option_layout,
  q.figure_kind, q.answer_source
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1
FOR KEY SHARE OF pi;

-- name: GetMistakeOverview :one
WITH base AS (
  SELECT
    m.id, m.owner_id, m.paper_question_id, m.question_id AS mistake_question_id, m.stem_latex,
    b.id AS batch_id, b.class_id, qr.question_no,
    CASE WHEN b.id IS NOT NULL THEN qr.question_id END AS result_question_id,
    CASE WHEN b.id IS NOT NULL THEN qr.wrong_excerpt_latex END AS wrong_excerpt_latex,
    CASE WHEN b.id IS NOT NULL THEN s.id END AS submission_id,
    CASE WHEN b.id IS NOT NULL THEN s.student_id END AS student_id, s.label,
    pq.id AS slot_id, pq.question_id AS slot_question_id
  FROM mistakes m
  LEFT JOIN question_results qr ON qr.id = m.question_result_id
  LEFT JOIN submissions s ON s.id = qr.submission_id
  LEFT JOIN batches b ON b.id = s.batch_id AND b.owner_id = m.owner_id
  LEFT JOIN paper_items pq ON pq.id = m.paper_question_id AND pq.owner_id = m.owner_id
  WHERE m.owner_id = $1
), facts AS (
  SELECT
    base.id,
    CASE
      WHEN base.slot_id IS NOT NULL
        AND COALESCE(base.result_question_id, base.mistake_question_id) IS NOT NULL
        AND base.slot_question_id IS DISTINCT FROM COALESCE(base.result_question_id, base.mistake_question_id)
      THEN NULL
      ELSE base.paper_question_id
    END AS paper_question_id,
    base.batch_id, base.class_id, base.question_no, base.submission_id, base.student_id, base.label,
    CASE
      WHEN base.paper_question_id IS NULL
        OR (base.slot_id IS NOT NULL
          AND COALESCE(base.result_question_id, base.mistake_question_id) IS NOT NULL
          AND base.slot_question_id IS DISTINCT FROM COALESCE(base.result_question_id, base.mistake_question_id))
      THEN CASE
        WHEN (COALESCE(base.result_question_id, base.mistake_question_id) IS NOT NULL
          AND base.mistake_question_id IS NOT NULL
          AND COALESCE(base.result_question_id, base.mistake_question_id) <> base.mistake_question_id)
          OR (base.mistake_question_id IS NULL
            AND base.slot_id IS NOT NULL
            AND COALESCE(base.result_question_id, base.mistake_question_id) IS NOT NULL
            AND base.slot_question_id IS DISTINCT FROM COALESCE(base.result_question_id, base.mistake_question_id))
        THEN COALESCE(q.stem_latex, base.wrong_excerpt_latex, '')
        ELSE base.stem_latex
      END
    END AS stem
  FROM base
  LEFT JOIN questions q
    ON q.id = COALESCE(base.result_question_id, base.mistake_question_id)
   AND q.owner_id = base.owner_id
), groups AS (
  SELECT
    paper_question_id,
    CASE
      WHEN count(submission_id) = 0 THEN count(*)
      ELSE count(DISTINCT COALESCE(student_id, submission_id))
    END AS errors
  FROM facts
  WHERE paper_question_id IS NOT NULL
  GROUP BY paper_question_id
), students AS (
  SELECT DISTINCT ON (student_id) id, student_id, label
  FROM facts
  WHERE student_id IS NOT NULL
    AND ($2::text = '' OR class_id = $2)
  ORDER BY student_id, id
)
SELECT
  count(*)::int AS total,
  (count(*) FILTER (WHERE errors >= 2))::int AS high_frequency,
  COALESCE((
    SELECT json_agg(json_build_object('value', student_id, 'label', COALESCE(NULLIF(label, ''), student_id)) ORDER BY id)
    FROM students
  ), '[]'::json)::jsonb AS students_json,
  COALESCE((
    SELECT json_agg(json_build_object(
      'id', id,
      'stemLatex', stem,
      'source', CASE WHEN batch_id IS NOT NULL THEN json_build_object(
        'batchId', batch_id,
        'questionNo', question_no,
        'submissionId', submission_id,
        'studentId', student_id
      ) END
    ))
    FROM facts
    WHERE paper_question_id IS NULL
  ), '[]'::json)::jsonb AS unbound_json
FROM groups;

-- name: BrowseMistakes :many
SELECT
  m.id, m.owner_id, m.question_result_id, m.paper_question_id, m.question_id,
  m.title, m.stem_latex, m.student_wrong_latex, m.analysis_latex,
  m.figure_svg, m.figure_image_key, m.figure_mode, m.topic_ids,
  m.favorite, m.mastered, m.corrections, m.similar_items,
  m.attempt_count, m.history_result_ids, m.normalized_text,
  (m.embedding IS NOT NULL)::boolean AS has_embedding,
  m.embedding_space, m.created_at, m.updated_at
FROM mistakes m
WHERE m.owner_id = $1
  AND ($2::boolean = false OR m.favorite = $3)
  AND ($4::boolean = false OR m.mastered = $5)
  AND ($6::text = '' OR m.topic_ids @> jsonb_build_array($6::text))
  AND (
    ($7::text = '' AND $8::text = '')
    OR EXISTS (
      SELECT 1
      FROM question_results qr
      JOIN submissions s ON s.id = qr.submission_id
      JOIN batches b ON b.id = s.batch_id
      WHERE qr.id = m.question_result_id
        AND b.owner_id = m.owner_id
        AND ($7::text = '' OR b.class_id = $7)
        AND ($8::text = '' OR s.student_id = $8)
    )
  )
ORDER BY m.id COLLATE "C" ASC;

-- name: ListMistakeSourcesByResultIDs :many
SELECT
  qr.id AS question_result_id,
  qr.question_id AS qr_question_id,
  qr.paper_question_id AS qr_paper_question_id,
  qr.paper_item_id AS qr_paper_item_id,
  qr.question_no,
  qr.page,
  qr.wrong_excerpt_latex,
  qr.answer_slice_key,
  qr.answer_regions,
  qr.anchor_y,
  qr.updated_at AS qr_updated_at,
  s.id AS submission_id,
  s.label AS submission_label,
  s.student_id,
  b.id AS batch_id,
  b.title AS batch_title,
  b.class_id,
  c.name AS class_name,
  b.owner_id AS batch_owner_id
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
LEFT JOIN classes c ON c.id = b.class_id
WHERE qr.id = ANY($1::text[])
  AND ($2::text = '' OR b.owner_id = $2);

-- name: ListHistoricalMistakeQIDsByResultIDs :many
SELECT owner_id, question_result_id, question_id
FROM mistakes
WHERE question_result_id = ANY($1::text[])
  AND question_id IS NOT NULL
  AND ($2::text = '' OR owner_id = $2);

-- name: ListPoolQuestionsByIDs :many
SELECT
  id, owner_id, pool_status, stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode,
  parts, options_json, structured_options, option_layout, figure_kind, answer_source, normalized_text
FROM questions
WHERE id = ANY($1::text[]);

-- name: ListPaperQuestionsByIDs :many
SELECT
  pi.id, pi.owner_id, pi.question_id, q.pool_status, q.stem_latex, q.analysis_latex, q.figure_svg, q.figure_image_key, q.figure_mode,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.options_json, q.structured_options, q.option_layout, q.figure_kind, q.answer_source, q.normalized_text
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[]);

-- name: UpsertMistake :one
INSERT INTO mistakes (
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  embedding, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5,
  $6, $7, $8, $9,
  $10, $11, $12, $13,
  $14, $15, $16, $17,
  $18, $19, $20,
  NULLIF($21::text, '')::vector, $22, $23, $24
)
ON CONFLICT (id) DO UPDATE SET
  paper_question_id = EXCLUDED.paper_question_id,
  question_id = EXCLUDED.question_id,
  title = EXCLUDED.title,
  stem_latex = EXCLUDED.stem_latex,
  student_wrong_latex = EXCLUDED.student_wrong_latex,
  analysis_latex = EXCLUDED.analysis_latex,
  figure_svg = EXCLUDED.figure_svg,
  figure_image_key = EXCLUDED.figure_image_key,
  figure_mode = EXCLUDED.figure_mode,
  topic_ids = EXCLUDED.topic_ids,
  favorite = EXCLUDED.favorite,
  mastered = EXCLUDED.mastered,
  corrections = EXCLUDED.corrections,
  similar_items = EXCLUDED.similar_items,
  normalized_text = EXCLUDED.normalized_text,
  embedding = CASE
    WHEN $25::boolean THEN mistakes.embedding
    ELSE NULLIF($21::text, '')::vector
  END,
  embedding_space = CASE
    WHEN $25::boolean THEN mistakes.embedding_space
    ELSE EXCLUDED.embedding_space
  END,
  updated_at = EXCLUDED.updated_at
RETURNING
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at;

-- name: DeleteMistakeByID :exec
DELETE FROM mistakes WHERE id = $1;

-- name: IsMistakeFigureKeyReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM questions q WHERE q.figure_image_key = $1)
  OR EXISTS (SELECT 1 FROM mistakes m WHERE m.figure_image_key = $1)
  OR EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.question_snapshot_figure_keys IS NOT NULL
      AND a.question_snapshot_figure_keys @> ARRAY[$1::text]
  )
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = $1)
  OR EXISTS (
    SELECT 1 FROM questions q
    WHERE q.structured_options @> $2::jsonb
       OR q.parts @> $2::jsonb
       OR q.parts @> $3::jsonb
  )
)::boolean AS referenced;

-- name: GetUserEmbeddingPrefs :one
SELECT id, prefs FROM users WHERE id = $1;

-- name: HasExternalEmbeddingProvider :one
SELECT EXISTS (
  SELECT 1 FROM providers
  WHERE (owner_id = $1 OR shared = true)
    AND ($2::text = '' OR id = $2)
    AND embedding_model IS NOT NULL
    AND btrim(embedding_model) <> ''
)::boolean AS found;
