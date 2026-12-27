-- name: GetAdminUserCounts :one
SELECT
  COUNT(*)::bigint AS total,
  COUNT(*) FILTER (WHERE role = 'admin')::bigint AS admins,
  COUNT(*) FILTER (WHERE role = 'teacher')::bigint AS teachers,
  COUNT(*) FILTER (WHERE role = 'student')::bigint AS students,
  COUNT(*) FILTER (WHERE NOT disabled)::bigint AS active,
  COUNT(*) FILTER (WHERE disabled)::bigint AS disabled
FROM users;

-- name: ListAdminEngineCountsByKind :many
SELECT
  api,
  COUNT(*)::bigint AS total,
  COUNT(*) FILTER (WHERE shared)::bigint AS shared,
  COUNT(*) FILTER (WHERE NOT shared)::bigint AS private_count
FROM providers
GROUP BY api
ORDER BY api ASC;

-- name: GetAdminTeachingCounts :one
SELECT
  (SELECT COUNT(*) FROM classes)::bigint AS classes,
  (SELECT COUNT(*) FROM papers)::bigint AS papers,
  (SELECT COUNT(*) FROM batches)::bigint AS batches,
  (SELECT COUNT(*) FROM assignments)::bigint AS assignments,
  (SELECT COUNT(*) FROM submissions)::bigint AS submissions,
  (SELECT COUNT(*) FROM mistakes)::bigint AS mistakes;

-- name: ListAdminAiUsageByUser :many
WITH raw_calls AS (
  SELECT
    b.owner_id,
    CASE
      WHEN NULLIF(qr.ai_meta->>'callId', '') IS NOT NULL
        THEN 'id:' || (qr.ai_meta->>'callId')
      ELSE
        'legacy:' || qr.submission_id || ':' ||
        COALESCE(qr.ai_meta->>'model', '') || ':' ||
        COALESCE(qr.ai_meta->>'durationMs', '0') || ':' ||
        COALESCE(qr.ai_meta->>'inputTokens', '0') || ':' ||
        COALESCE(qr.ai_meta->>'outputTokens', '0')
    END AS call_key,
    (
      CASE WHEN jsonb_typeof(qr.ai_meta->'inputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((qr.ai_meta->>'inputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
      +
      CASE WHEN jsonb_typeof(qr.ai_meta->'outputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((qr.ai_meta->>'outputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
    )::bigint AS tokens,
    CASE WHEN jsonb_typeof(qr.ai_meta->'costUsd') = 'number'
      THEN LEAST(GREATEST((qr.ai_meta->>'costUsd')::numeric, 0), 1000000000000::numeric)::double precision
      ELSE 0::double precision END AS cost_usd,
    qr.id AS sort_id,
    0::bigint AS sort_ord
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  WHERE qr.ai_meta IS NOT NULL
    AND jsonb_typeof(qr.ai_meta) = 'object'

  UNION ALL

  SELECT
    b.owner_id,
    CASE
      WHEN NULLIF(ex.elem->>'callId', '') IS NOT NULL
        THEN 'id:' || (ex.elem->>'callId')
      ELSE 'extra:' || qr.id || ':' || ex.ord::text
    END AS call_key,
    (
      CASE WHEN jsonb_typeof(ex.elem->'inputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((ex.elem->>'inputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
      +
      CASE WHEN jsonb_typeof(ex.elem->'outputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((ex.elem->>'outputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
    )::bigint AS tokens,
    CASE WHEN jsonb_typeof(ex.elem->'costUsd') = 'number'
      THEN LEAST(GREATEST((ex.elem->>'costUsd')::numeric, 0), 1000000000000::numeric)::double precision
      ELSE 0::double precision END AS cost_usd,
    qr.id AS sort_id,
    ex.ord::bigint AS sort_ord
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(qr.ai_meta->'extraCalls') = 'array' THEN qr.ai_meta->'extraCalls'
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS ex(elem, ord)
  WHERE qr.ai_meta IS NOT NULL
    AND jsonb_typeof(qr.ai_meta) = 'object'
    AND jsonb_typeof(ex.elem) = 'object'
),
deduped AS (
  SELECT DISTINCT ON (call_key)
    owner_id,
    tokens,
    cost_usd
  FROM raw_calls
  ORDER BY call_key, sort_id, sort_ord
),
ai_usage AS (
  SELECT
    owner_id,
    LEAST(COALESCE(SUM(tokens), 0), 9223372036854775807)::bigint AS total_tokens,
    COALESCE(SUM(cost_usd), 0)::double precision AS estimated_cost_usd
  FROM deduped
  GROUP BY owner_id
)
SELECT
  u.id AS owner_id,
  COALESCE(au.total_tokens, 0)::bigint AS total_tokens,
  COALESCE(au.estimated_cost_usd, 0)::double precision AS estimated_cost_usd
FROM users u
LEFT JOIN ai_usage au ON au.owner_id = u.id
ORDER BY u.id ASC;

-- name: ListAdminUsersWithStats :many
WITH batch_counts AS (
  SELECT owner_id, COUNT(*)::bigint AS cnt
  FROM batches
  GROUP BY owner_id
),
submission_counts AS (
  SELECT b.owner_id, COUNT(*)::bigint AS cnt
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  GROUP BY b.owner_id
),
mistake_counts AS (
  SELECT owner_id, COUNT(*)::bigint AS cnt
  FROM mistakes
  GROUP BY owner_id
),
raw_calls AS (
  SELECT
    b.owner_id,
    CASE
      WHEN NULLIF(qr.ai_meta->>'callId', '') IS NOT NULL
        THEN 'id:' || (qr.ai_meta->>'callId')
      ELSE
        'legacy:' || qr.submission_id || ':' ||
        COALESCE(qr.ai_meta->>'model', '') || ':' ||
        COALESCE(qr.ai_meta->>'durationMs', '0') || ':' ||
        COALESCE(qr.ai_meta->>'inputTokens', '0') || ':' ||
        COALESCE(qr.ai_meta->>'outputTokens', '0')
    END AS call_key,
    (
      CASE WHEN jsonb_typeof(qr.ai_meta->'inputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((qr.ai_meta->>'inputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
      +
      CASE WHEN jsonb_typeof(qr.ai_meta->'outputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((qr.ai_meta->>'outputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
    )::bigint AS tokens,
    CASE WHEN jsonb_typeof(qr.ai_meta->'costUsd') = 'number'
      THEN LEAST(GREATEST((qr.ai_meta->>'costUsd')::numeric, 0), 1000000000000::numeric)::double precision
      ELSE 0::double precision END AS cost_usd,
    qr.id AS sort_id,
    0::bigint AS sort_ord
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  WHERE qr.ai_meta IS NOT NULL
    AND jsonb_typeof(qr.ai_meta) = 'object'

  UNION ALL

  SELECT
    b.owner_id,
    CASE
      WHEN NULLIF(ex.elem->>'callId', '') IS NOT NULL
        THEN 'id:' || (ex.elem->>'callId')
      ELSE 'extra:' || qr.id || ':' || ex.ord::text
    END AS call_key,
    (
      CASE WHEN jsonb_typeof(ex.elem->'inputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((ex.elem->>'inputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
      +
      CASE WHEN jsonb_typeof(ex.elem->'outputTokens') = 'number'
        THEN LEAST(GREATEST(ROUND((ex.elem->>'outputTokens')::numeric), 0), 9007199254740991)
        ELSE 0 END
    )::bigint AS tokens,
    CASE WHEN jsonb_typeof(ex.elem->'costUsd') = 'number'
      THEN LEAST(GREATEST((ex.elem->>'costUsd')::numeric, 0), 1000000000000::numeric)::double precision
      ELSE 0::double precision END AS cost_usd,
    qr.id AS sort_id,
    ex.ord::bigint AS sort_ord
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(qr.ai_meta->'extraCalls') = 'array' THEN qr.ai_meta->'extraCalls'
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS ex(elem, ord)
  WHERE qr.ai_meta IS NOT NULL
    AND jsonb_typeof(qr.ai_meta) = 'object'
    AND jsonb_typeof(ex.elem) = 'object'
),
deduped AS (
  SELECT DISTINCT ON (call_key)
    owner_id,
    tokens,
    cost_usd
  FROM raw_calls
  ORDER BY call_key, sort_id, sort_ord
),
ai_usage AS (
  SELECT
    owner_id,
    LEAST(COALESCE(SUM(tokens), 0), 9223372036854775807)::bigint AS total_tokens,
    COALESCE(SUM(cost_usd), 0)::double precision AS estimated_cost_usd
  FROM deduped
  GROUP BY owner_id
)
SELECT
  u.id,
  u.username,
  u.display_name,
  u.temporary_password_expires_at,
  u.role,
  u.disabled,
  u.prefs,
  u.created_at,
  COALESCE(bc.cnt, 0)::bigint AS batch_count,
  COALESCE(sc.cnt, 0)::bigint AS submission_count,
  COALESCE(mc.cnt, 0)::bigint AS mistake_count,
  COALESCE(au.total_tokens, 0)::bigint AS total_tokens,
  COALESCE(au.estimated_cost_usd, 0)::double precision AS estimated_cost_usd
FROM users u
LEFT JOIN batch_counts bc ON bc.owner_id = u.id
LEFT JOIN submission_counts sc ON sc.owner_id = u.id
LEFT JOIN mistake_counts mc ON mc.owner_id = u.id
LEFT JOIN ai_usage au ON au.owner_id = u.id
ORDER BY u.id ASC;

-- name: ListAdminClasses :many
WITH member_counts AS (
  SELECT class_id, COUNT(DISTINCT student_id)::bigint AS student_count
  FROM memberships
  GROUP BY class_id
),
assignment_counts AS (
  SELECT class_id, COUNT(*)::bigint AS assignment_count
  FROM assignments
  GROUP BY class_id
),
submission_stats AS (
  SELECT
    a.class_id,
    COUNT(*) FILTER (WHERE asub.state IN ('submitted', 'grading', 'graded', 'returned'))::bigint AS submitted_count,
    COUNT(*) FILTER (WHERE asub.state = 'returned')::bigint AS returned_count
  FROM assignment_submissions asub
  JOIN assignments a ON a.id = asub.assignment_id
  GROUP BY a.class_id
)
SELECT
  c.id,
  c.name,
  c.code,
  c.owner_id,
  u.username AS owner_username,
  COALESCE(mc.student_count, 0)::bigint AS student_count,
  COALESCE(ac.assignment_count, 0)::bigint AS assignment_count,
  COALESCE(ss.submitted_count, 0)::bigint AS submitted_count,
  COALESCE(ss.returned_count, 0)::bigint AS returned_count,
  c.created_at
FROM classes c
LEFT JOIN users u ON u.id = c.owner_id
LEFT JOIN member_counts mc ON mc.class_id = c.id
LEFT JOIN assignment_counts ac ON ac.class_id = c.id
LEFT JOIN submission_stats ss ON ss.class_id = c.id
ORDER BY c.created_at DESC, c.id ASC;

-- name: ListAdminEngines :many
SELECT
  p.id,
  p.owner_id,
  p.name,
  p.api,
  p.base_url,
  p.model,
  p.thinking,
  p.embedding_model,
  p.shared,
  p.input_cost,
  p.output_cost,
  p.created_at,
  u.username AS owner_username
FROM providers p
LEFT JOIN users u ON u.id = p.owner_id
ORDER BY p.shared DESC, p.created_at DESC, p.id ASC;
