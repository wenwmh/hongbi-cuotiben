-- name: ListMistakesByOwner :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwners :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndResultID :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_result_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndResultIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_result_id = ANY($2::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByResultIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE question_result_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndQuestionID :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndQuestionIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_id = ANY($2::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByQuestionIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE question_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: LockMistakeByID :one
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE id = $1
FOR UPDATE;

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
  question_result_id = EXCLUDED.question_result_id,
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
  attempt_count = EXCLUDED.attempt_count,
  history_result_ids = EXCLUDED.history_result_ids,
  normalized_text = EXCLUDED.normalized_text,
  embedding = CASE WHEN $25::boolean THEN NULLIF($21::text, '')::vector ELSE mistakes.embedding END,
  embedding_space = EXCLUDED.embedding_space,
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
DELETE FROM mistakes
WHERE id = $1;

-- name: CountMistakesByQuestionID :one
SELECT count(*)::int AS total
FROM mistakes
WHERE question_id = $1;

-- name: IsFigureKeyReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM questions q WHERE q.figure_image_key = $1::text)
  OR EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.figure_image_key = $1::text)
  OR EXISTS (SELECT 1 FROM mistakes m WHERE m.figure_image_key = $1::text)
  OR EXISTS (
    SELECT 1 FROM questions q
    WHERE q.structured_options @> jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))
       OR q.parts @> jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))
       OR q.parts @> jsonb_build_array(jsonb_build_object('structuredOptions', jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))))
  )
  OR EXISTS (
    SELECT 1 FROM paper_questions pq
    WHERE pq.structured_options @> jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))
       OR pq.parts @> jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))
       OR pq.parts @> jsonb_build_array(jsonb_build_object('structuredOptions', jsonb_build_array(jsonb_build_object('figureImageKey', $1::text))))
  )
)::boolean AS referenced;

-- name: IsCorrectionImageKeyReferenced :one
SELECT EXISTS (
  SELECT 1 FROM mistakes m
  WHERE m.corrections @> jsonb_build_array(jsonb_build_object('imageKey', $1::text))
)::boolean AS referenced;
