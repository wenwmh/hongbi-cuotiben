import type pg from 'pg';

export interface AdminUserAiUsage {
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AdminOverviewDbStats {
  users: {
    total: number;
    admins: number;
    teachers: number;
    students: number;
    active: number;
    disabled: number;
  };
  engines: {
    total: number;
    shared: number;
    private: number;
    byKind: Record<string, number>;
  };
  teaching: {
    classes: number;
    papers: number;
    batches: number;
    assignments: number;
    submissions: number;
    mistakes: number;
  };
  userIds: string[];
  aiUsageByUser: Map<string, AdminUserAiUsage>;
}

export interface AdminUserDbStats {
  batches: number;
  submissions: number;
  mistakes: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

type QueryFn = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;

const AI_USAGE_BY_OWNER_SQL = `
WITH raw_calls AS (
  SELECT
    b.owner_id,
    qr.id AS qr_id,
    0 AS ord,
    CASE
      WHEN NULLIF(qr.ai_meta->>'callId', '') IS NOT NULL
        THEN 'id:' || (qr.ai_meta->>'callId')
      ELSE 'legacy:' || qr.submission_id || ':' ||
           COALESCE(qr.ai_meta->>'model', '') || ':' ||
           COALESCE(qr.ai_meta->>'durationMs', '') || ':' ||
           COALESCE(qr.ai_meta->>'inputTokens', '') || ':' ||
           COALESCE(qr.ai_meta->>'outputTokens', '')
    END AS call_key,
    (
      CASE
        WHEN jsonb_typeof(qr.ai_meta->'inputTokens') = 'number'
          THEN LEAST(GREATEST(trunc((qr.ai_meta->>'inputTokens')::numeric), 0::numeric), 9000000000000000::numeric)::bigint
        ELSE 0::bigint
      END +
      CASE
        WHEN jsonb_typeof(qr.ai_meta->'outputTokens') = 'number'
          THEN LEAST(GREATEST(trunc((qr.ai_meta->>'outputTokens')::numeric), 0::numeric), 9000000000000000::numeric)::bigint
        ELSE 0::bigint
      END
    ) AS tokens,
    CASE
      WHEN jsonb_typeof(qr.ai_meta->'costUsd') = 'number'
        THEN LEAST(GREATEST((qr.ai_meta->>'costUsd')::numeric, 0::numeric), 1000000000000::numeric)::double precision
      ELSE 0::double precision
    END AS cost_usd
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  WHERE qr.ai_meta IS NOT NULL
    AND jsonb_typeof(qr.ai_meta) = 'object'
  UNION ALL
  SELECT
    b.owner_id,
    qr.id AS qr_id,
    ex.ord::int AS ord,
    CASE
      WHEN NULLIF(ex.elem->>'callId', '') IS NOT NULL
        THEN 'id:' || (ex.elem->>'callId')
      ELSE 'extra:' || qr.id || ':' || ex.ord::text
    END AS call_key,
    (
      CASE
        WHEN jsonb_typeof(ex.elem->'inputTokens') = 'number'
          THEN LEAST(GREATEST(trunc((ex.elem->>'inputTokens')::numeric), 0::numeric), 9000000000000000::numeric)::bigint
        ELSE 0::bigint
      END +
      CASE
        WHEN jsonb_typeof(ex.elem->'outputTokens') = 'number'
          THEN LEAST(GREATEST(trunc((ex.elem->>'outputTokens')::numeric), 0::numeric), 9000000000000000::numeric)::bigint
        ELSE 0::bigint
      END
    ) AS tokens,
    CASE
      WHEN jsonb_typeof(ex.elem->'costUsd') = 'number'
        THEN LEAST(GREATEST((ex.elem->>'costUsd')::numeric, 0::numeric), 1000000000000::numeric)::double precision
      ELSE 0::double precision
    END AS cost_usd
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
    qr_id,
    ord,
    tokens,
    cost_usd
  FROM raw_calls
  ORDER BY call_key, qr_id ASC, ord ASC
)
SELECT
  owner_id,
  COALESCE(SUM(tokens), 0)::bigint AS total_tokens,
  COALESCE(SUM(cost_usd ORDER BY qr_id ASC, ord ASC), 0)::double precision AS estimated_cost_usd
FROM deduped
GROUP BY owner_id`;

async function queryAiUsageByOwner(query: QueryFn): Promise<Map<string, AdminUserAiUsage>> {
  const { rows } = await query(AI_USAGE_BY_OWNER_SQL);
  const out = new Map<string, AdminUserAiUsage>();
  for (const row of rows) {
    const uid = String(row.owner_id ?? '');
    if (!uid) continue;
    const rawTokens = Number(row.total_tokens ?? 0);
    const rawCost = Number(row.estimated_cost_usd ?? 0);
    out.set(uid, {
      totalTokens: Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : 0,
      estimatedCostUsd: Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0,
    });
  }
  return out;
}

export async function queryAdminOverviewStats(query: QueryFn): Promise<AdminOverviewDbStats> {
  const userSummaryRes = await query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE role = 'admin')::int AS admins,
      COUNT(*) FILTER (WHERE role = 'teacher')::int AS teachers,
      COUNT(*) FILTER (WHERE role = 'student')::int AS students,
      COUNT(*) FILTER (WHERE NOT disabled)::int AS active,
      COUNT(*) FILTER (WHERE disabled)::int AS disabled,
      COALESCE(array_agg(id ORDER BY id), ARRAY[]::text[]) AS user_ids
    FROM users`);
  const uRow = userSummaryRes.rows[0] ?? {};

  const engineRes = await query(`
    SELECT
      api,
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE shared)::int AS shared
    FROM providers
    GROUP BY api`);
  let engineTotal = 0;
  let engineShared = 0;
  const byKind: Record<string, number> = {};
  for (const row of engineRes.rows) {
    const cnt = Number(row.total ?? 0);
    const sh = Number(row.shared ?? 0);
    engineTotal += cnt;
    engineShared += sh;
    byKind[String(row.api)] = cnt;
  }

  const teachingRes = await query(`
    SELECT
      (SELECT COUNT(*)::int FROM classes) AS classes,
      (SELECT COUNT(*)::int FROM papers) AS papers,
      (SELECT COUNT(*)::int FROM batches) AS batches,
      (SELECT COUNT(*)::int FROM assignments) AS assignments,
      (SELECT COUNT(*)::int FROM submissions) AS submissions,
      (SELECT COUNT(*)::int FROM mistakes) AS mistakes`);
  const tRow = teachingRes.rows[0] ?? {};

  const aiUsageByUser = await queryAiUsageByOwner(query);

  return {
    users: {
      total: Number(uRow.total ?? 0),
      admins: Number(uRow.admins ?? 0),
      teachers: Number(uRow.teachers ?? 0),
      students: Number(uRow.students ?? 0),
      active: Number(uRow.active ?? 0),
      disabled: Number(uRow.disabled ?? 0),
    },
    engines: {
      total: engineTotal,
      shared: engineShared,
      private: engineTotal - engineShared,
      byKind,
    },
    teaching: {
      classes: Number(tRow.classes ?? 0),
      papers: Number(tRow.papers ?? 0),
      batches: Number(tRow.batches ?? 0),
      assignments: Number(tRow.assignments ?? 0),
      submissions: Number(tRow.submissions ?? 0),
      mistakes: Number(tRow.mistakes ?? 0),
    },
    userIds: Array.isArray(uRow.user_ids) ? uRow.user_ids.map(String) : [],
    aiUsageByUser,
  };
}

export async function queryAdminUserStats(query: QueryFn): Promise<Map<string, AdminUserDbStats>> {
  const out = new Map<string, AdminUserDbStats>();
  const ensure = (uid: string): AdminUserDbStats => {
    let cur = out.get(uid);
    if (!cur) {
      cur = { batches: 0, submissions: 0, mistakes: 0, totalTokens: 0, estimatedCostUsd: 0 };
      out.set(uid, cur);
    }
    return cur;
  };

  const batchRes = await query('SELECT owner_id, COUNT(*)::int AS cnt FROM batches GROUP BY owner_id');
  for (const row of batchRes.rows) {
    ensure(String(row.owner_id)).batches = Number(row.cnt ?? 0);
  }

  const subRes = await query(
    'SELECT b.owner_id, COUNT(*)::int AS cnt FROM submissions s JOIN batches b ON b.id = s.batch_id GROUP BY b.owner_id',
  );
  for (const row of subRes.rows) {
    ensure(String(row.owner_id)).submissions = Number(row.cnt ?? 0);
  }

  const mistakeRes = await query('SELECT owner_id, COUNT(*)::int AS cnt FROM mistakes GROUP BY owner_id');
  for (const row of mistakeRes.rows) {
    ensure(String(row.owner_id)).mistakes = Number(row.cnt ?? 0);
  }

  const aiUsageByUser = await queryAiUsageByOwner(query);
  for (const [uid, usage] of aiUsageByUser.entries()) {
    const cur = ensure(uid);
    cur.totalTokens = usage.totalTokens;
    cur.estimatedCostUsd = usage.estimatedCostUsd;
  }

  return out;
}
