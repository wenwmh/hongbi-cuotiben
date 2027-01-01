-- name: ListSnapshotQuestions :many
SELECT pi.id, pi.no, pi.order_index, q.stem_latex, q.options_json, q.structured_options,
       q.pool_status, q.option_layout, q.figure_kind, q.figure_svg, q.figure_image_key, q.parts
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id AND q.owner_id = pi.owner_id
WHERE pi.paper_id = $1 AND pi.owner_id = $2
ORDER BY pi.order_index ASC, pi.id ASC;

-- name: ListStudentFeedbackArchive :many
SELECT a.id, a.title, c.name AS class_name, h.returned_at, b.show_answers,
       s.id AS submission_id, s.total_score, s.max_score
FROM assignments a
JOIN classes c ON c.id = a.class_id
JOIN memberships m ON m.class_id = c.id AND m.student_id = $2
JOIN batches b ON b.id = a.batch_id AND b.class_id = c.id AND b.owner_id = a.owner_id
JOIN assignment_submissions h ON h.assignment_id = a.id AND h.student_id = m.student_id
JOIN submissions s ON s.id = h.submission_id AND s.batch_id = b.id AND s.student_id = m.student_id
WHERE a.class_id = $1 AND h.state = 'returned' AND h.submission_id IS NOT NULL AND b.published
ORDER BY h.returned_at DESC NULLS LAST, a.created_at DESC, a.id
LIMIT 50;
