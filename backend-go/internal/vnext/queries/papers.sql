-- name: CreatePaper :exec
INSERT INTO papers (tenant_id,paper_id,owner_id) VALUES ($1,$2,$3);

-- name: GetPaper :one
SELECT * FROM papers WHERE tenant_id=$1 AND paper_id=$2;

-- name: CreatePaperRevision :exec
INSERT INTO paper_revisions (tenant_id,paper_revision_id,paper_id,revision_no,title)
VALUES ($1,$2,$3,$4,$5);

-- name: GetPaperRevision :one
SELECT * FROM paper_revisions WHERE tenant_id=$1 AND paper_revision_id=$2;

-- name: AddPaperItem :exec
INSERT INTO paper_items (tenant_id,paper_revision_id,paper_item_id,order_index,section_title,display_no,
    revision_id,max_units,score_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: ListPaperItems :many
SELECT * FROM paper_items WHERE tenant_id=$1 AND paper_revision_id=$2 ORDER BY order_index;

-- name: PublishPaper :exec
INSERT INTO published_papers (tenant_id,paper_id,paper_revision_id) VALUES ($1,$2,$3);

-- name: AdvancePaper :execrows
UPDATE papers SET current_revision_id=$3 WHERE tenant_id=$1 AND paper_id=$2
AND current_revision_id IS NOT DISTINCT FROM sqlc.narg(previous_revision_id)::text AND archived_at IS NULL;
