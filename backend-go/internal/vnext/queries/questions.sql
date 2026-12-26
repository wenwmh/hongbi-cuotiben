-- name: CreateQuestion :exec
INSERT INTO questions (tenant_id,question_id,owner_id,subject) VALUES ($1,$2,$3,$4);

-- name: GetQuestion :one
SELECT * FROM questions WHERE tenant_id=$1 AND question_id=$2;

-- name: CreateQuestionRevision :exec
INSERT INTO question_revisions (tenant_id,revision_id,question_id,subject,revision_no,editor_id,
    question_type,stem_latex,answer_latex,answer_source,analysis_latex,option_layout,option_media_mode)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13);

-- name: GetQuestionRevision :one
SELECT * FROM question_revisions WHERE tenant_id=$1 AND revision_id=$2;

-- name: AddQuestionTag :exec
INSERT INTO question_tags (tenant_id,revision_id,node_id,subject,dimension,is_primary,path_snapshot)
VALUES ($1,$2,$3,$4,$5,$6,$7);

-- name: ListQuestionTags :many
SELECT * FROM question_tags WHERE tenant_id=$1 AND revision_id=$2 ORDER BY is_primary DESC,node_id;

-- name: AddQuestionPart :exec
INSERT INTO question_parts (tenant_id,revision_id,part_id,position,stem_latex,option_media_mode)
VALUES ($1,$2,$3,$4,$5,$6);

-- name: AddQuestionOption :exec
INSERT INTO question_options (tenant_id,revision_id,part_id,option_key,content_latex)
VALUES ($1,$2,$3,$4,$5);

-- name: PublishQuestion :exec
INSERT INTO published_questions (tenant_id,question_id,revision_id) VALUES ($1,$2,$3);

-- name: AdvanceQuestion :execrows
UPDATE questions SET current_revision_id=$3 WHERE tenant_id=$1 AND question_id=$2
AND current_revision_id IS NOT DISTINCT FROM sqlc.narg(previous_revision_id)::text AND archived_at IS NULL;
