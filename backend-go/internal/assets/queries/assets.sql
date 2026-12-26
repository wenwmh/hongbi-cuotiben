-- name: GetPaperOwnerByID :one
SELECT id, owner_id FROM papers WHERE id = $1;

-- name: GetQuestionOwnerByID :one
SELECT id, owner_id, figure_kind, figure_image_key, structured_options, parts
FROM questions
WHERE id = $1;

-- name: GetPaperQuestionAuthByID :one
SELECT pi.id, pi.paper_id, pi.owner_id, q.figure_kind, q.figure_image_key, q.structured_options, q.parts
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: GetSubmissionAuthByID :one
SELECT
  s.id,
  s.batch_id,
  s.student_id,
  s.source_files,
  b.owner_id AS batch_owner_id,
  b.published AS batch_published,
  b.show_answers AS batch_show_answers,
  (b.class_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships m WHERE m.class_id = b.class_id AND m.student_id = s.student_id
  ))::boolean AS current_member,
  EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id) AS is_online_batch,
  EXISTS (
    SELECT 1 FROM assignment_submissions asub
    JOIN assignments linked ON linked.id = asub.assignment_id AND linked.batch_id = b.id AND linked.class_id = b.class_id
    WHERE asub.submission_id = s.id AND asub.student_id = s.student_id AND asub.state = 'returned'
  ) AS is_returned,
  EXISTS (
    SELECT 1 FROM assignments a
    JOIN memberships mem ON mem.class_id = a.class_id
    WHERE a.batch_id = b.id AND mem.student_id = s.student_id
  ) AS is_enrolled
FROM submissions s
JOIN batches b ON b.id = s.batch_id
WHERE s.id = $1;

-- name: GetAssignmentAuthByID :one
SELECT id, owner_id, class_id, batch_id FROM assignments WHERE id = $1;

-- name: IsStudentEnrolledInClass :one
SELECT EXISTS (
  SELECT 1 FROM memberships WHERE class_id = $1 AND student_id = $2
) AS enrolled;

-- name: GetMistakeAuthByID :one
SELECT id, owner_id, question_id, paper_question_id, question_result_id, figure_image_key, history_result_ids
FROM mistakes
WHERE id = $1;

-- name: ListMistakeOwnAttempts :many
SELECT
  qr.id AS result_id,
  s.student_id,
  b.published AS batch_published,
  b.show_answers AS batch_show_answers,
  (b.class_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships m WHERE m.class_id = b.class_id AND m.student_id = s.student_id
  ))::boolean AS current_member,
  EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id) AS is_online_batch,
  EXISTS (
    SELECT 1 FROM assignment_submissions asub
    JOIN assignments linked ON linked.id = asub.assignment_id AND linked.batch_id = b.id AND linked.class_id = b.class_id
    WHERE asub.submission_id = s.id AND asub.student_id = s.student_id AND asub.state = 'returned'
  ) AS is_returned,
  EXISTS (
    SELECT 1 FROM assignments a
    JOIN memberships mem ON mem.class_id = a.class_id
    WHERE a.batch_id = b.id AND mem.student_id = s.student_id
  ) AS is_enrolled
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
WHERE qr.id = ANY($1::text[]);

-- name: CanStudentReadQuestionViaVisibleSub :one
SELECT EXISTS (
  SELECT 1
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  JOIN question_results qr ON qr.submission_id = s.id
  LEFT JOIN paper_items pi_pq ON pi_pq.id = qr.paper_question_id
  LEFT JOIN paper_items pi ON pi.id = qr.paper_item_id
  WHERE s.student_id = $1
    AND b.published = true
    AND (b.class_id IS NULL OR EXISTS (
      SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
    ))
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignments a
        JOIN memberships mem ON mem.class_id = a.class_id
        JOIN assignment_submissions asub ON asub.assignment_id = a.id
        WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
          AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
      )
    )
    AND (
      qr.question_id = $2
      OR (qr.question_id IS NULL AND (pi_pq.question_id = $2 OR pi.question_id = $2))
    )
) AS allowed;

-- name: CanStudentReadQuestionViaMistake :one
SELECT EXISTS (
  SELECT 1
  FROM mistakes m
  LEFT JOIN paper_items pi ON pi.id = m.paper_question_id
  WHERE m.owner_id = $1
    AND (m.question_id = $2 OR (m.question_id IS NULL AND pi.question_id = $2))
    AND (
      (m.question_result_id IS NULL AND jsonb_array_length(COALESCE(m.history_result_ids, '[]'::jsonb)) = 0)
      OR EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        JOIN batches b ON b.id = s.batch_id
        WHERE (
          qr.id = m.question_result_id
          OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
        )
        AND s.student_id = $1
        AND b.published = true
        AND (b.class_id IS NULL OR EXISTS (
          SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
        ))
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignments a
            JOIN memberships mem ON mem.class_id = a.class_id
            JOIN assignment_submissions asub ON asub.assignment_id = a.id
            WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
              AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
          )
        )
      )
      OR NOT EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        WHERE qr.id = m.question_result_id
           OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
      )
    )
) AS allowed;

-- name: CanStudentReadPaperQuestionFigure :one
SELECT EXISTS (
  SELECT 1
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  JOIN question_results qr ON qr.submission_id = s.id
  WHERE s.student_id = $1
    AND b.published = true
    AND (b.class_id IS NULL OR EXISTS (
      SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
    ))
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignments a
        JOIN memberships mem ON mem.class_id = a.class_id
        JOIN assignment_submissions asub ON asub.assignment_id = a.id
        WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
          AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
      )
    )
    AND (qr.paper_question_id = $2 OR qr.paper_item_id = $2)
) AS allowed;

-- name: CanStudentReadPaperQuestionViaMistake :one
SELECT EXISTS (
  SELECT 1
  FROM mistakes m
  WHERE m.owner_id = $1
    AND m.paper_question_id = $2
    AND (
      (m.question_result_id IS NULL AND jsonb_array_length(COALESCE(m.history_result_ids, '[]'::jsonb)) = 0)
      OR EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        JOIN batches b ON b.id = s.batch_id
        WHERE (
          qr.id = m.question_result_id
          OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
        )
        AND s.student_id = $1
        AND (qr.paper_question_id = $2 OR qr.paper_item_id = $2)
        AND b.published = true
        AND (b.class_id IS NULL OR EXISTS (
          SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
        ))
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignments a
            JOIN memberships mem ON mem.class_id = a.class_id
            JOIN assignment_submissions asub ON asub.assignment_id = a.id
            WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
              AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
          )
        )
      )
      OR NOT EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        WHERE qr.id = m.question_result_id
           OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
      )
    )
) AS allowed;

-- name: FindDocumentPageOwnerByKey :one
SELECT owner_type, owner_id
FROM document_pages
WHERE full_image_key = $1 OR preview_image_key = $1
LIMIT 1;
