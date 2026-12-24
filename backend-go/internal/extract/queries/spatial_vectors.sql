-- name: ListDocumentPagesByPaper :many
SELECT id, owner_type, owner_id, page_set_id, page_index, source_file_index,
       source_page_no, printed_page_label, width_px, height_px, rotation_deg,
       pdf_matrix, full_image_key, preview_image_key, created_at
FROM document_pages
WHERE owner_type = 'paper' AND owner_id = $1 AND page_set_id = $1
ORDER BY page_index ASC;

-- name: UpsertDocumentPage :one
INSERT INTO document_pages (
  id, owner_type, owner_id, page_set_id, page_index, source_file_index,
  source_page_no, printed_page_label, width_px, height_px, rotation_deg,
  pdf_matrix, full_image_key, preview_image_key, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15
)
ON CONFLICT (owner_type, owner_id, page_set_id, page_index) DO UPDATE SET
  source_file_index = EXCLUDED.source_file_index,
  source_page_no = EXCLUDED.source_page_no,
  printed_page_label = EXCLUDED.printed_page_label,
  width_px = EXCLUDED.width_px,
  height_px = EXCLUDED.height_px,
  rotation_deg = EXCLUDED.rotation_deg,
  pdf_matrix = EXCLUDED.pdf_matrix,
  full_image_key = EXCLUDED.full_image_key,
  preview_image_key = EXCLUDED.preview_image_key
RETURNING id, owner_type, owner_id, page_set_id, page_index, source_file_index,
          source_page_no, printed_page_label, width_px, height_px, rotation_deg,
          pdf_matrix, full_image_key, preview_image_key, created_at;

-- name: DeleteDocumentPageByID :exec
DELETE FROM document_pages WHERE id = $1;

-- name: ListSpatialRegionsByTarget :many
SELECT id, document_page_id, target_type, target_id, sub_key, bbox_norm,
       raw_reported_page, crop_image_key, crop_mode, origin,
       verification_status, verification_note, diagram_ir_version,
       redraw_quality_score, created_at, updated_at
FROM spatial_regions
WHERE target_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: UpsertSpatialRegion :one
INSERT INTO spatial_regions (
  id, document_page_id, target_type, target_id, sub_key, bbox_norm,
  raw_reported_page, crop_image_key, crop_mode, origin,
  verification_status, verification_note, diagram_ir_version,
  redraw_quality_score, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10,
  $11, $12, $13,
  $14, $15, $16
)
ON CONFLICT (id) DO UPDATE SET
  document_page_id = EXCLUDED.document_page_id,
  bbox_norm = EXCLUDED.bbox_norm,
  raw_reported_page = EXCLUDED.raw_reported_page,
  crop_image_key = EXCLUDED.crop_image_key,
  crop_mode = EXCLUDED.crop_mode,
  origin = EXCLUDED.origin,
  verification_status = EXCLUDED.verification_status,
  verification_note = EXCLUDED.verification_note,
  diagram_ir_version = EXCLUDED.diagram_ir_version,
  redraw_quality_score = EXCLUDED.redraw_quality_score,
  updated_at = EXCLUDED.updated_at
RETURNING id, document_page_id, target_type, target_id, sub_key, bbox_norm,
          raw_reported_page, crop_image_key, crop_mode, origin,
          verification_status, verification_note, diagram_ir_version,
          redraw_quality_score, created_at, updated_at;

-- name: DeleteSpatialRegionByID :exec
DELETE FROM spatial_regions WHERE id = $1;

-- name: DeleteSpatialRegionsForTargetsOnPaper :exec
DELETE FROM spatial_regions sr
USING document_pages dp
WHERE sr.document_page_id = dp.id
  AND dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[]);

-- name: FindPreferredSpatialRegionForQuestion :one
SELECT sr.bbox_norm, sr.verification_status, dp.page_index, dp.full_image_key, dp.preview_image_key
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[])
ORDER BY (CASE WHEN sr.target_type = 'question_stem_figure' THEN 0 ELSE 1 END) ASC,
         sr.updated_at DESC
LIMIT 1;

-- name: ListQuestionIDsForPaper :many
SELECT t.qid
FROM (
  SELECT pi.question_id AS qid FROM paper_items pi WHERE pi.paper_id = $1
  UNION
  SELECT pq.question_id AS qid FROM paper_questions pq WHERE pq.paper_id = $1 AND pq.question_id IS NOT NULL
) t
ORDER BY t.qid COLLATE "C" ASC;

-- name: GetQuestionForVectorIndex :one
SELECT id, owner_id, kind, stem_latex, options_json, structured_options, parts,
       knowledge_points, normalized_text, content_fingerprint, embedding_space,
       (embedding IS NOT NULL) AS has_embedding, updated_at
FROM questions
WHERE id = $1;

-- name: ListPaperQuestionsForVectorIndexByQuestionID :many
SELECT id, owner_id, stem_latex, normalized_text, embedding_space,
       (embedding IS NOT NULL) AS has_embedding, updated_at
FROM paper_questions
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: ListPaperQuestionsForVectorIndexByPaperID :many
SELECT id, owner_id, question_id, stem_latex, normalized_text, embedding_space,
       (embedding IS NOT NULL) AS has_embedding, updated_at
FROM paper_questions
WHERE paper_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: UpdateQuestionVectorColumns :execrows
UPDATE questions
SET normalized_text = $2,
    content_fingerprint = CASE WHEN content_fingerprint = '' THEN $3 ELSE content_fingerprint END,
    embedding = NULLIF($4::text, '')::vector,
    embedding_space = $5,
    updated_at = $6
WHERE id = $1
  AND stem_latex = $7;

-- name: UpdatePaperQuestionVectorColumns :execrows
UPDATE paper_questions
SET normalized_text = $2,
    embedding = NULLIF($3::text, '')::vector,
    embedding_space = $4,
    updated_at = $5
WHERE id = $1
  AND stem_latex = $6;

-- name: SearchSimilarPaperQuestionsByVector :many
SELECT pq.id, pq.paper_id, p.title AS paper_title, pq.no, pq.stem_latex,
       pq.normalized_text,
       (1.0 - (pq.embedding <=> $3::text::vector))::double precision AS vec_sim,
       similarity(pq.normalized_text, $2)::double precision AS kw_sim
FROM paper_questions pq
JOIN papers p ON p.id = pq.paper_id
WHERE pq.owner_id = $1
  AND (
    (pq.embedding IS NOT NULL AND pq.embedding_space = $4)
    OR similarity(pq.normalized_text, $2) > 0.15
  )
ORDER BY GREATEST(
  CASE WHEN pq.embedding IS NOT NULL AND pq.embedding_space = $4
       THEN (1.0 - (pq.embedding <=> $3::text::vector)) ELSE 0 END,
  similarity(pq.normalized_text, $2)
) DESC
LIMIT $5;

-- name: SearchSimilarMistakesByVector :many
SELECT m.id, m.title, m.stem_latex, m.normalized_text,
       (1.0 - (m.embedding <=> $3::text::vector))::double precision AS vec_sim,
       similarity(m.normalized_text, $2)::double precision AS kw_sim
FROM mistakes m
WHERE m.owner_id = $1
  AND (
    (m.embedding IS NOT NULL AND m.embedding_space = $4)
    OR similarity(m.normalized_text, $2) > 0.15
  )
ORDER BY GREATEST(
  CASE WHEN m.embedding IS NOT NULL AND m.embedding_space = $4
       THEN (1.0 - (m.embedding <=> $3::text::vector)) ELSE 0 END,
  similarity(m.normalized_text, $2)
) DESC
LIMIT $5;
