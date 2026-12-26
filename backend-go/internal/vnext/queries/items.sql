-- name: CreateFreeItem :exec
INSERT INTO free_items (tenant_id,assessment_id,free_item_id,stem_latex,evidence_page_id)
VALUES ($1,$2,$3,$4,$5);

-- name: AddAssessmentItem :exec
INSERT INTO assessment_items (tenant_id,assessment_id,assessment_item_id,order_index,binding_mode,
    paper_revision_id,paper_item_id,revision_id,free_item_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: ListAssessmentItems :many
SELECT * FROM assessment_items WHERE tenant_id=$1 AND assessment_id=$2 ORDER BY order_index;

-- name: AddScoringLeaf :exec
INSERT INTO scoring_leaves (tenant_id,assessment_id,assessment_item_id,scoring_leaf_id,scoring_mode,
    standard_revision,standard,max_units,score_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: ListScoringLeaves :many
SELECT * FROM scoring_leaves WHERE tenant_id=$1 AND assessment_id=$2 ORDER BY assessment_item_id,scoring_leaf_id;
