-- New calls are immutable. A shared grading window and retried callbacks
-- can report the same call many times. Store neither prompts nor responses.
CREATE TABLE IF NOT EXISTS ai_usage_events (
  call_id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('grade', 'recheck', 'extract', 'student', 'helper', 'probe')),
  model text NOT NULL,
  input_tokens bigint NOT NULL CHECK (input_tokens >= 0),
  cached_input_tokens bigint NOT NULL CHECK (cached_input_tokens BETWEEN 0 AND input_tokens),
  output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
  cost_usd double precision CHECK (cost_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_usage_events_owner_time_idx ON ai_usage_events (owner_id, created_at);

-- Include historical results and older writers without mutating question_results.
-- Keep sql/queries/admin.sql's legacy identity and numeric guards. Additional
-- grading windows are primary calls unless linked to the independent read.
CREATE OR REPLACE VIEW admin_ai_usage AS
WITH legacy AS (
  SELECT b.owner_id, qr.id, a.ord, a.meta,
    CASE WHEN NULLIF(a.meta->>'callId','') IS NOT NULL THEN 'id:' || (a.meta->>'callId')
         WHEN a.ord > 1 THEN 'extra:' || qr.id || ':' || (a.ord-1)::text
         ELSE concat_ws(':', 'legacy', qr.submission_id, COALESCE(a.meta->>'model',''),
                        COALESCE(a.meta->>'durationMs','0'), COALESCE(a.meta->>'inputTokens','0'),
                        COALESCE(a.meta->>'outputTokens','0')) END AS call_key,
    CASE WHEN a.meta->>'callId' = qr.recheck->'aiMeta'->>'callId'
           OR a.meta->>'callId' LIKE 'recheck-%' THEN 'recheck' ELSE 'grade' END AS stage,
    COALESCE(a.meta->>'model', CASE WHEN a.meta->>'callId' = qr.recheck->'aiMeta'->>'callId'
      THEN qr.recheck->>'model' END, qr.ai_meta->>'model', '') AS model
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(qr.ai_meta) ||
    CASE WHEN jsonb_typeof(qr.ai_meta->'extraCalls')='array' THEN qr.ai_meta->'extraCalls'
         ELSE '[]'::jsonb END) WITH ORDINALITY a(meta, ord)
  WHERE jsonb_typeof(qr.ai_meta)='object' AND jsonb_typeof(a.meta)='object'
    AND NOT EXISTS (SELECT 1 FROM ai_usage_events e WHERE e.call_id = a.meta->>'callId')
), dedup AS (
  SELECT DISTINCT ON (call_key) owner_id, stage, model,
    CASE WHEN jsonb_typeof(meta->'inputTokens')='number'
      THEN least(greatest(round((meta->>'inputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS input_tokens,
    CASE WHEN jsonb_typeof(meta->'cachedInputTokens')='number'
      THEN least(greatest(round((meta->>'cachedInputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS cached,
    CASE WHEN jsonb_typeof(meta->'outputTokens')='number'
      THEN least(greatest(round((meta->>'outputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS output_tokens,
    CASE WHEN jsonb_typeof(meta->'costUsd')='number'
      THEN least(greatest((meta->>'costUsd')::numeric,0),1000000000000)::double precision END AS cost_usd
  FROM legacy ORDER BY call_key, id, ord
)
SELECT owner_id, stage, model, input_tokens, least(cached,input_tokens) AS cached_input_tokens, output_tokens, cost_usd
FROM dedup
UNION ALL
SELECT owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd
FROM ai_usage_events;
