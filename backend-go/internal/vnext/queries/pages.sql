-- name: CreatePage :exec
INSERT INTO document_pages (tenant_id,page_id,assessment_id,attempt_id,file_id,file_page,original_sha256,
    page_sha256,algorithm_version,width_px,height_px,rotation_applied,transform,logical_order)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14);

-- name: ReorderPage :execrows
UPDATE document_pages SET logical_order=$3 WHERE tenant_id=$1 AND page_id=$2;

-- name: GetPage :one
SELECT * FROM document_pages WHERE tenant_id=$1 AND page_id=$2;

-- name: ListDuplicatePages :many
SELECT p.page_id, s.participant_id, s.attempt_id, p.logical_order, p.page_sha256
FROM document_pages p
JOIN submissions s USING (tenant_id,assessment_id,attempt_id)
JOIN assessment_participants a USING (tenant_id,assessment_id,participant_id)
WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND s.attempt_id=a.current_attempt_id
AND a.retired_at IS NULL AND EXISTS (
    SELECT FROM document_pages d JOIN submissions other USING (tenant_id,assessment_id,attempt_id)
    JOIN assessment_participants b USING (tenant_id,assessment_id,participant_id)
    WHERE d.tenant_id=p.tenant_id AND d.assessment_id=p.assessment_id
    AND other.attempt_id=b.current_attempt_id AND b.retired_at IS NULL AND other.participant_id<>s.participant_id
    AND (d.original_sha256=p.original_sha256 OR
        (d.algorithm_version=p.algorithm_version AND d.page_sha256=p.page_sha256))
) ORDER BY p.page_id;
