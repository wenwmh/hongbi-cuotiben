-- name: CreateTerm :exec
INSERT INTO academic_terms (tenant_id,term_id,calendar_id,timezone,granularity,code,starts_on,ends_on,is_current)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: LockCalendar :many
SELECT term_id, is_current FROM academic_terms
WHERE tenant_id=$1 AND calendar_id=$2 AND granularity=$3 ORDER BY term_id FOR UPDATE;

-- name: SetCurrentTerm :execrows
UPDATE academic_terms SET is_current=$3 WHERE tenant_id=$1 AND term_id=$2;

-- name: CreateTaxonomyNode :exec
INSERT INTO taxonomy_nodes (tenant_id,node_id,scope_type,scope_id,subject,dimension,code,name,parent_id)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: GetTaxonomyNode :one
SELECT * FROM taxonomy_nodes WHERE tenant_id=$1 AND node_id=$2;

-- name: MoveTaxonomyNode :execrows
UPDATE taxonomy_nodes SET parent_id=$3 WHERE tenant_id=$1 AND node_id=$2 AND archived_at IS NULL;
