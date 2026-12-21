-- name: ListPoolQuestionsByFingerprints :many
SELECT id, content_fingerprint, created_at
FROM questions
WHERE owner_id = $1
  AND content_fingerprint = ANY($2::text[])
  AND content_fingerprint <> ''
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: LockPaperItemsByIDs :many
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score,
       part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;
