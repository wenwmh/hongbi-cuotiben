import { countRows } from '@hongbi/db';
import {
  adminClassSummary,
  adminEngineSummary,
  adminOverview,
  provider,
  z,
} from '@hongbi/schema';
import type { BrandConfig, Entities } from '@hongbi/schema';
import type { Context } from './context.js';
import { prefix } from './context.js';

export interface AiUsageTotals {
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AggregateAiUsageInput {
  users?: readonly Pick<Entities['users'], 'id'>[];
  batches: readonly Pick<Entities['batches'], 'id' | 'ownerId'>[];
  submissions: readonly Pick<Entities['submissions'], 'id' | 'batchId'>[];
  results: readonly Pick<Entities['questionResults'], 'submissionId' | 'aiMeta'>[];
  auxAiUsageByUser: ReadonlyMap<string, AiUsageTotals>;
}

/**
 * 与 GET /api/admin/users 共享的 AI 用量去重与聚合纯函数：
 * 1. 同一次窗口调用的 aiMeta 会挂在多道题上，按 callId（或旧数据复合键）严格去重，
 *    并计入重叠窗口保留在 extraCalls 的用量；
 * 2. 累加运行期辅助 AI 调用（auxAiUsageByUser，如错题苏格拉底辅导）；
 * 3. 当传入 users 列表时，按相同遍历顺序汇总全站 total，确保与 /admin/users 按用户求和严格相等。
 */
export function aggregateAiUsage({
  users,
  batches,
  submissions,
  results,
  auxAiUsageByUser,
}: AggregateAiUsageInput): { byUser: Map<string, AiUsageTotals>; total: AiUsageTotals } {
  const ownerByBatch = new Map(batches.map((b) => [b.id, b.ownerId]));
  const ownerBySub = new Map(submissions.map((s) => [s.id, ownerByBatch.get(s.batchId) ?? '']));
  const byUser = new Map<string, AiUsageTotals>();
  const getUsage = (uid: string) => {
    let usage = byUser.get(uid);
    if (!usage) {
      usage = { totalTokens: 0, estimatedCostUsd: 0 };
      byUser.set(uid, usage);
    }
    return usage;
  };

  const seenCalls = new Set<string>();
  for (const r of results) {
    const uid = ownerBySub.get(r.submissionId);
    if (!uid || !r.aiMeta) continue;
    const st = getUsage(uid);
    const entries = [
      {
        key: r.aiMeta.callId
          ? `id:${r.aiMeta.callId}`
          : `legacy:${r.submissionId}:${r.aiMeta.model}:${r.aiMeta.durationMs}:${r.aiMeta.inputTokens}:${r.aiMeta.outputTokens}`,
        inputTokens: r.aiMeta.inputTokens,
        outputTokens: r.aiMeta.outputTokens,
        costUsd: r.aiMeta.costUsd ?? 0,
      },
      ...(r.aiMeta.extraCalls ?? []).map((ex) => ({
        key: `id:${ex.callId}`,
        inputTokens: ex.inputTokens,
        outputTokens: ex.outputTokens,
        costUsd: ex.costUsd ?? 0,
      })),
    ];
    for (const entry of entries) {
      if (seenCalls.has(entry.key)) continue;
      seenCalls.add(entry.key);
      st.totalTokens += entry.inputTokens + entry.outputTokens;
      st.estimatedCostUsd += entry.costUsd;
    }
  }

  for (const [uid, aux] of auxAiUsageByUser.entries()) {
    const st = getUsage(uid);
    st.totalTokens += aux.totalTokens;
    st.estimatedCostUsd += aux.estimatedCostUsd;
  }

  const total: AiUsageTotals = { totalTokens: 0, estimatedCostUsd: 0 };
  if (users) {
    for (const u of users) {
      const st = byUser.get(u.id);
      if (!st) continue;
      total.totalTokens += st.totalTokens;
      total.estimatedCostUsd += st.estimatedCostUsd;
    }
  } else {
    for (const st of byUser.values()) {
      total.totalTokens += st.totalTokens;
      total.estimatedCostUsd += st.estimatedCostUsd;
    }
  }

  return { byUser, total };
}

const SUBMITTED_ASSIGNMENT_STATES = new Set<string>(['submitted', 'grading', 'graded', 'returned']);

function compareDescByCreatedAt(
  a: { id: string; createdAt: string },
  b: { id: string; createdAt: string },
): number {
  const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (diff !== 0 && Number.isFinite(diff)) return diff;
  const cmp = b.createdAt.localeCompare(a.createdAt);
  if (cmp !== 0) return cmp;
  return a.id.localeCompare(b.id);
}

export interface AdminRoutesOptions {
  auxAiUsageByUser: ReadonlyMap<string, AiUsageTotals>;
  resolveBrandConfig: () => BrandConfig;
}

export function adminRoutes(ctx: Context, opts: AdminRoutesOptions) {
  const { app, admin, workflow } = ctx;
  const { db } = workflow.deps;
  const { auxAiUsageByUser, resolveBrandConfig } = opts;

  app.get(prefix + '/admin/overview', { schema: { response: { 200: adminOverview } } }, async (req) => {
    await admin(req);
    if (db.adminOverviewStats) {
      const stats = await db.adminOverviewStats();
      const usage: AiUsageTotals = { totalTokens: 0, estimatedCostUsd: 0 };
      for (const uid of stats.userIds) {
        const dbUsage = stats.aiUsageByUser.get(uid);
        const auxUsage = auxAiUsageByUser.get(uid);
        if (dbUsage) {
          usage.totalTokens += dbUsage.totalTokens;
          usage.estimatedCostUsd += dbUsage.estimatedCostUsd;
        }
        if (auxUsage) {
          usage.totalTokens += auxUsage.totalTokens;
          usage.estimatedCostUsd += auxUsage.estimatedCostUsd;
        }
      }
      return {
        users: stats.users,
        engines: stats.engines,
        teaching: stats.teaching,
        usage,
        brand: resolveBrandConfig(),
      };
    }

    const [
      users,
      providers,
      classCount,
      paperCount,
      batches,
      assignmentCount,
      submissions,
      results,
      mistakeCount,
    ] = await Promise.all([
      db.list('users'),
      db.list('providers'),
      countRows(db, 'classes'),
      countRows(db, 'papers'),
      db.list('batches'),
      countRows(db, 'assignments'),
      db.list('submissions'),
      db.list('questionResults'),
      countRows(db, 'mistakes'),
    ]);

    let admins = 0;
    let teachers = 0;
    let students = 0;
    let active = 0;
    let disabled = 0;
    for (const u of users) {
      if (u.role === 'admin') admins++;
      else if (u.role === 'teacher') teachers++;
      else if (u.role === 'student') students++;
      if (u.disabled) disabled++;
      else active++;
    }

    let shared = 0;
    let privateCount = 0;
    const byKind: Record<string, number> = {};
    for (const p of providers) {
      if (p.shared) shared++;
      else privateCount++;
      byKind[p.api] = (byKind[p.api] ?? 0) + 1;
    }

    const { total: usage } = aggregateAiUsage({
      users,
      batches,
      submissions,
      results,
      auxAiUsageByUser,
    });

    return {
      users: {
        total: users.length,
        admins,
        teachers,
        students,
        active,
        disabled,
      },
      engines: {
        total: providers.length,
        shared,
        private: privateCount,
        byKind,
      },
      teaching: {
        classes: classCount,
        papers: paperCount,
        batches: batches.length,
        assignments: assignmentCount,
        submissions: submissions.length,
        mistakes: mistakeCount,
      },
      usage,
      brand: resolveBrandConfig(),
    };
  });

  app.get(
    prefix + '/admin/classes',
    { schema: { response: { 200: z.array(adminClassSummary) } } },
    async (req) => {
      await admin(req);
      const [classes, users, memberships, assignments, assignmentSubmissions] = await Promise.all([
        db.list('classes'),
        db.list('users'),
        db.list('memberships'),
        db.list('assignments'),
        db.list('assignmentSubmissions'),
      ]);

      const usernameById = new Map(users.map((u) => [u.id, u.username]));
      const studentIdsByClass = new Map<string, Set<string>>();
      for (const m of memberships) {
        let set = studentIdsByClass.get(m.classId);
        if (!set) {
          set = new Set<string>();
          studentIdsByClass.set(m.classId, set);
        }
        set.add(m.studentId);
      }

      const assignmentCountByClass = new Map<string, number>();
      const classIdByAssignment = new Map<string, string>();
      for (const a of assignments) {
        classIdByAssignment.set(a.id, a.classId);
        assignmentCountByClass.set(a.classId, (assignmentCountByClass.get(a.classId) ?? 0) + 1);
      }

      const submittedCountByClass = new Map<string, number>();
      const returnedCountByClass = new Map<string, number>();
      for (const as of assignmentSubmissions) {
        const classId = classIdByAssignment.get(as.assignmentId);
        if (!classId) continue;
        if (SUBMITTED_ASSIGNMENT_STATES.has(as.state)) {
          submittedCountByClass.set(classId, (submittedCountByClass.get(classId) ?? 0) + 1);
        }
        if (as.state === 'returned') {
          returnedCountByClass.set(classId, (returnedCountByClass.get(classId) ?? 0) + 1);
        }
      }

      return [...classes].sort(compareDescByCreatedAt).map((c) => ({
        id: c.id,
        name: c.name,
        code: c.code,
        ownerId: c.ownerId,
        ownerUsername: usernameById.get(c.ownerId) ?? null,
        studentCount: studentIdsByClass.get(c.id)?.size ?? 0,
        assignmentCount: assignmentCountByClass.get(c.id) ?? 0,
        submittedCount: submittedCountByClass.get(c.id) ?? 0,
        returnedCount: returnedCountByClass.get(c.id) ?? 0,
        createdAt: c.createdAt,
      }));
    },
  );

  app.get(
    prefix + '/admin/engines',
    { schema: { response: { 200: z.array(adminEngineSummary) } } },
    async (req) => {
      await admin(req);
      const [providers, users] = await Promise.all([db.list('providers'), db.list('users')]);
      const usernameById = new Map(users.map((u) => [u.id, u.username]));
      return [...providers]
        .sort((a, b) => Number(b.shared) - Number(a.shared) || compareDescByCreatedAt(a, b))
        .map((p) =>
          adminEngineSummary.parse({
            ...provider.parse(p),
            ownerUsername: usernameById.get(p.ownerId) ?? null,
          }),
        );
    },
  );
}
