import { listLite, listQuestionsPage } from '@hongbi/db';
import type { Filter, SearchFilter, SearchTable } from '@hongbi/db';
import { LOCAL_EMBEDDING_SPACE, normalizeLatexForSearch, reciprocalRankFusion } from '@hongbi/grading-core';
import type { Entities, MistakeMatchMeta } from '@hongbi/schema';
import { z } from '@hongbi/schema';
import type { Context } from './context.js';

export const searchBody = z.object({
  q: z.string().trim().min(1).max(4000),
  mode: z.enum(['keyword', 'hybrid', 'rerank']),
  limit: z.number().int().min(1).max(100).default(20),
});

export interface ScoredSearchItem<K extends SearchTable> {
  row: Entities[K];
  matchMeta: MistakeMatchMeta;
}

const LOCAL_SEMANTIC_THRESHOLD = 0.22;
const EXTERNAL_SEMANTIC_THRESHOLD = 0.35;
const SEMANTIC_HARD_FLOOR = 0.12;

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function matchTierFromScore(score: number): { tier: MistakeMatchMeta['tier']; label: string } {
  if (score >= 85) return { tier: 'exact', label: '精准命中' };
  if (score >= 65) return { tier: 'high', label: '高度相关' };
  if (score >= 42) return { tier: 'medium', label: '语义相关' };
  return { tier: 'low', label: '弱相关' };
}

function extractSearchTerms(rawQ: string, normQ: string): string[] {
  const candidates: string[] = [];
  const push = (s: string) => {
    const trimmed = s.trim();
    if (trimmed.length >= 2 && trimmed.length <= 60) candidates.push(trimmed);
  };
  const trimmedNorm = normQ.trim();
  const trimmedRaw = rawQ.trim();
  if (trimmedRaw.length <= 24) push(trimmedRaw);
  if (trimmedNorm.length <= 24) push(trimmedNorm);

  for (const part of trimmedNorm.split(/\s+/)) {
    if (part.length >= 2) push(part);
  }
  const cjkSegments = trimmedNorm.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const seg of cjkSegments) {
    if (seg.length <= 12) push(seg);
    // 补充常见 3 字 / 2 字片段，优先长词
    if (seg.length >= 4) {
      for (let i = 0; i <= seg.length - 3 && candidates.length < 32; i++) {
        push(seg.slice(i, i + 3));
      }
    }
    if (seg.length >= 3) {
      for (let i = 0; i <= seg.length - 2 && candidates.length < 44; i++) {
        push(seg.slice(i, i + 2));
      }
    }
  }
  const mathTokens = trimmedNorm.match(/\\[a-z]+|[a-z0-9_]+(?:\^[0-9]+)?/gi) ?? [];
  for (const tok of mathTokens) {
    if (tok.length >= 2) push(tok);
  }
  // 单字查询兜底
  if (candidates.length === 0 && trimmedNorm.length === 1) {
    candidates.push(trimmedNorm);
  }
  // 去重并按长度降序，优先保留较长有意义词组
  const seen = new Set<string>();
  return candidates
    .sort((a, b) => b.length - a.length)
    .filter((t) => {
      const key = t.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function analyzeMatches<K extends SearchTable>(row: Entities[K], rawQ: string, normQ: string) {
  const titleText = 'title' in row ? row.title : '';
  const bodyText = row.normalizedText || row.stemLatex;
  const titleLower = titleText.toLowerCase();
  const hayLower = `${titleText} ${bodyText} ${row.stemLatex}`.toLowerCase();
  const cleanLower = normQ.trim().toLowerCase();
  const rawLower = rawQ.trim().toLowerCase();

  const exactTitle = Boolean(
    (cleanLower && titleLower.includes(cleanLower)) || (rawLower && titleLower.includes(rawLower)),
  );
  const exactPhrase = Boolean(
    exactTitle ||
      (cleanLower && hayLower.includes(cleanLower)) ||
      (rawLower && hayLower.includes(rawLower)),
  );

  const terms = extractSearchTerms(rawQ, normQ);
  const matchedTerms: string[] = [];
  for (const term of terms) {
    const lower = term.toLowerCase();
    if (!hayLower.includes(lower)) continue;
    // 跳过已被更长已命中词包含的子串，保持高亮简洁无冗余
    if (matchedTerms.some((existing) => existing.toLowerCase().includes(lower))) continue;
    matchedTerms.push(term);
    if (matchedTerms.length >= 8) break;
  }

  return { matchedTerms, exactTitle, exactPhrase };
}

export function scoreKeywordItem<K extends SearchTable>(
  row: Entities[K],
  kwScore: number,
  rawQ: string,
  normQ: string,
): ScoredSearchItem<K> {
  const { matchedTerms, exactTitle, exactPhrase } = analyzeMatches(row, rawQ, normQ);
  let score: number;
  if (exactTitle) {
    score = clampScore(92 + Math.min(8, kwScore * 8));
  } else if (exactPhrase) {
    score = clampScore(86 + Math.min(10, kwScore * 10));
  } else if (matchedTerms.length >= 2) {
    score = clampScore(68 + Math.min(20, kwScore * 20));
  } else {
    score = clampScore(45 + Math.min(28, kwScore * 32));
  }
  const { tier, label } = matchTierFromScore(score);
  return {
    row,
    matchMeta: {
      score,
      tier,
      label,
      channels: ['keyword'],
      matchedTerms,
    },
  };
}

export function buildHybridScored<K extends SearchTable>(
  kwRows: Array<{ row: Entities[K]; score: number }>,
  nearRows: Array<{ row: Entities[K]; similarity: number }>,
  space: string,
  rawQ: string,
  normQ: string,
  limit: number,
): ScoredSearchItem<K>[] {
  const isLocalSpace = space === LOCAL_EMBEDDING_SPACE;
  const semanticThreshold = isLocalSpace ? LOCAL_SEMANTIC_THRESHOLD : EXTERNAL_SEMANTIC_THRESHOLD;

  const merged = new Map<
    string,
    { row: Entities[K]; kwScore: number; semSim: number; hasKw: boolean; hasSem: boolean }
  >();
  for (const item of kwRows) {
    merged.set(item.row.id, {
      row: item.row,
      kwScore: item.score,
      semSim: 0,
      hasKw: true,
      hasSem: false,
    });
  }
  for (const item of nearRows) {
    const existing = merged.get(item.row.id);
    if (existing) {
      existing.semSim = item.similarity;
      existing.hasSem = true;
    } else {
      merged.set(item.row.id, {
        row: item.row,
        kwScore: 0,
        semSim: item.similarity,
        hasKw: false,
        hasSem: true,
      });
    }
  }

  const kept: Array<{
    row: Entities[K];
    kwScore: number;
    semSim: number;
    score: number;
    matchMeta: MistakeMatchMeta;
  }> = [];

  for (const entry of merged.values()) {
    const passesNoiseFilter = entry.kwScore > 0 || entry.semSim >= semanticThreshold;
    if (!passesNoiseFilter) continue;

    const { matchedTerms, exactTitle, exactPhrase } = analyzeMatches(entry.row, rawQ, normQ);
    const semNorm =
      entry.semSim <= SEMANTIC_HARD_FLOOR
        ? 0
        : isLocalSpace
          ? Math.min(1, Math.max(0, (entry.semSim - SEMANTIC_HARD_FLOOR) / 0.68))
          : Math.min(1, Math.max(0, (entry.semSim - 0.2) / 0.65));

    const channels: MistakeMatchMeta['channels'] = [];
    let score: number;
    if (entry.kwScore > 0 && entry.semSim >= semanticThreshold) {
      channels.push('keyword', 'semantic');
      score = clampScore(56 + entry.kwScore * 24 + semNorm * 20);
      if (exactTitle) score = Math.max(score, 93);
      else if (exactPhrase) score = Math.max(score, 88);
    } else if (entry.kwScore > 0) {
      channels.push('keyword');
      if (entry.semSim >= SEMANTIC_HARD_FLOOR) channels.push('semantic');
      score = exactTitle
        ? clampScore(90 + entry.kwScore * 8)
        : exactPhrase
          ? clampScore(85 + entry.kwScore * 9)
          : clampScore(48 + entry.kwScore * 34 + semNorm * 6);
    } else {
      channels.push('semantic');
      score = Math.min(84, clampScore(42 + semNorm * 42));
    }

    const { tier, label } = matchTierFromScore(score);
    kept.push({
      row: entry.row,
      kwScore: entry.kwScore,
      semSim: entry.semSim,
      score,
      matchMeta: {
        score,
        tier,
        label,
        channels,
        matchedTerms,
      },
    });
  }

  if (kept.length === 0) {
    // 若全部低于语义阈值，仅当最高语义分 >= 硬底线时保留 Top 1 弱相关参考，否则返回空列表杜绝噪音
    let best: { row: Entities[K]; semSim: number } | null = null;
    for (const entry of merged.values()) {
      if (entry.hasSem && entry.semSim >= SEMANTIC_HARD_FLOOR) {
        if (!best || entry.semSim > best.semSim) {
          best = { row: entry.row, semSim: entry.semSim };
        }
      }
    }
    if (!best) return [];
    const lowScore = clampScore(20 + ((best.semSim - SEMANTIC_HARD_FLOOR) / 0.25) * 18);
    return [
      {
        row: best.row,
        matchMeta: {
          score: Math.min(39, lowScore),
          tier: 'low',
          label: '弱相关',
          channels: ['semantic'],
          matchedTerms: [],
          reason: '未找到高匹配项，仅保留语义最接近的 1 条供参考',
        },
      },
    ];
  }

  return kept
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.kwScore - a.kwScore ||
        b.semSim - a.semSim ||
        a.row.id.localeCompare(b.row.id),
    )
    .slice(0, limit)
    .map(({ row, matchMeta }) => ({ row, matchMeta }));
}

export async function searchScored<K extends SearchTable>(
  { workflow, limitAi, recordAiUsage }: Context,
  k: K,
  f: SearchFilter,
  body: z.infer<typeof searchBody>,
  resolvedTarget?: Awaited<ReturnType<Context['workflow']['resolveEmbeddingTarget']>>,
): Promise<ScoredSearchItem<K>[]> {
  const { db } = workflow.deps;
  const q = normalizeLatexForSearch(body.q);
  if (!q) return [];
  const depth = Math.min(500, Math.max(100, body.limit * 3));

  if (body.mode === 'keyword') {
    const kwRows = await db.keywordScored(k, f, q, body.limit);
    return kwRows.map((x) => scoreKeywordItem(x.row, x.score, body.q, q));
  }

  // 单次快照读取用户检索策略：off 模式下无论 hybrid 还是 rerank 均严格降级为纯关键词检索
  const target = resolvedTarget ?? await workflow.resolveEmbeddingTarget(f.ownerId);
  if (target.mode === 'off') {
    const kwRows = await db.keywordScored(k, f, q, body.limit);
    return kwRows.map((x) => scoreKeywordItem(x.row, x.score, body.q, q));
  }

  if (body.mode === 'rerank') {
    limitAi(f.ownerId);
    const vecRes = await workflow.embedWithTarget(target, q);
    const [kwRows, nearRows] = await Promise.all([
      db.keywordScored(k, f, q, 25),
      db.nearestScored(k, { ...f, embeddingSpace: vecRes.space }, vecRes.embedding, 25),
    ]);
    const hybridRanked = buildHybridScored(kwRows, nearRows, vecRes.space, body.q, q, 25);
    const hybridById = new Map(hybridRanked.map((item) => [item.row.id, item]));

    // 构造供 AI 精排的候选池（兼容小型未建向量错题本，避免漏检）
    const pool: Entities[K][] = hybridRanked.map((item) => item.row);
    if (pool.length < 10) {
      const listFilter: Record<string, unknown> = { ownerId: f.ownerId };
      if (f.paperId && k !== 'questions') listFilter.paperId = f.paperId;
      if (f.favorite !== undefined) listFilter.favorite = f.favorite;
      if (f.mastered !== undefined) listFilter.mastered = f.mastered;
      if (k === 'questions') {
        if (f.poolStatus) listFilter.poolStatus = f.poolStatus;
        if (f.subject) listFilter.subject = f.subject;
        if (f.kind) listFilter.kind = f.kind;
      }
      const paperQuestionIdSet =
        k === 'questions' && f.paperId
          ? new Set((await db.list('paperItems', { paperId: f.paperId })).map((pi) => pi.questionId))
          : null;
      const candidates = k === 'questions' && !f.paperId
        ? (await listQuestionsPage(db, { ...f, offset: 0, limit: 25 })).items as Entities[K][]
        : await listLite(db, k, listFilter as Filter<K>);
      let extra = candidates.filter((r) => {
        if (paperQuestionIdSet && !paperQuestionIdSet.has(r.id)) return false;
        if (f.topicId && !('topicIds' in r && r.topicIds.includes(f.topicId))) return false;
        if (
          k === 'questions' &&
          !f.poolStatus &&
          !f.includeIncomplete &&
          'poolStatus' in r &&
          r.poolStatus === 'incomplete'
        ) {
          return false;
        }
        return true;
      });
      if (k === 'mistakes' && (f.classId || f.studentId) && extra.length > 0) {
        const resultIds = extra
          .map((r) => ('questionResultId' in r ? r.questionResultId : null))
          .filter((rid): rid is string => Boolean(rid));
        const sources = await db.mistakeSourcesByResultIds(resultIds, f.ownerId);
        extra = extra.filter((r) => {
          const rid = 'questionResultId' in r ? r.questionResultId : null;
          if (!rid) return false;
          const src = sources.get(rid);
          if (!src) return false;
          if (f.classId && src.classId !== f.classId) return false;
          if (f.studentId && src.studentId !== f.studentId) return false;
          return true;
        });
      }
      const seen = new Set(pool.map((r) => r.id));
      for (const r of extra) {
        if (!seen.has(r.id)) {
          pool.push(r);
          seen.add(r.id);
        }
        if (pool.length >= 25) break;
      }
    }
    if (pool.length === 0) return [];
    if (pool.length === 1) {
      const only = hybridById.get(pool[0].id);
      return only ? [only] : [];
    }

    try {
      const rankedIds = await workflow.rerank(
        f.ownerId,
        body.q,
        pool.map((r) => ({
          id: r.id,
          title:
            'title' in r
              ? r.title
              : 'no' in r
                ? `第 ${r.no} 题`
                : r.subject
                  ? `[${r.subject}] 题池题`
                  : '题池题',
          text: r.normalizedText || r.stemLatex,
        })),
        body.limit,
        (meta) => recordAiUsage(f.ownerId, meta),
      );
      if (!rankedIds.length) return hybridRanked.slice(0, body.limit);
      const byId = new Map(pool.map((r) => [r.id, r]));
      const out: ScoredSearchItem<K>[] = [];
      const uniqueIds = k === 'questions' ? [...new Set(rankedIds)] : rankedIds;
      const total = uniqueIds.length;
      for (let idx = 0; idx < total; idx++) {
        const rid = uniqueIds[idx];
        const row = byId.get(rid);
        if (!row) continue;
        const base = hybridById.get(rid);
        const { matchedTerms, exactTitle, exactPhrase } = analyzeMatches(row, body.q, q);
        const rankCurve = Math.max(48, Math.round(96 - idx * Math.min(8, 36 / Math.max(1, total))));
        const baseScore = base?.matchMeta.score ?? 52;
        let finalScore = clampScore(rankCurve * 0.72 + baseScore * 0.28);
        if (exactTitle) finalScore = Math.max(finalScore, 93);
        else if (exactPhrase) finalScore = Math.max(finalScore, 88);
        const { tier, label } = matchTierFromScore(finalScore);
        const channels: MistakeMatchMeta['channels'] = [
          ...new Set([...(base?.matchMeta.channels ?? []), 'ai_rerank' as const]),
        ];
        out.push({
          row,
          matchMeta: {
            score: finalScore,
            tier,
            label,
            channels,
            matchedTerms: base?.matchMeta.matchedTerms.length ? base.matchMeta.matchedTerms : matchedTerms,
            reason:
              idx === 0
                ? 'AI 语义精排第 1 位：与查询考点和题意高度契合'
                : `AI 语义精排第 ${idx + 1} 位：与查询题型或知识点相关`,
          },
        });
      }
      return out;
    } catch {
      return hybridRanked.slice(0, body.limit);
    }
  }

  // hybrid：基于同一 target 快照执行限流判断与向量生成，绝不产生两次配置读取竞态
  if (target.usesExternal) limitAi(f.ownerId);
  const { embedding: vec, space } = await workflow.embedWithTarget(target, q);
  const [kwRows, nearRows] = await Promise.all([
    db.keywordScored(k, f, q, depth),
    db.nearestScored(k, { ...f, embeddingSpace: space }, vec, depth),
  ]);
  return buildHybridScored(kwRows, nearRows, space, body.q, q, body.limit);
}

export async function search<K extends SearchTable>(
  { workflow, limitAi, recordAiUsage }: Context,
  k: K,
  f: SearchFilter,
  body: z.infer<typeof searchBody>,
) {
  const { db } = workflow.deps,
    q = normalizeLatexForSearch(body.q),
    depth = Math.min(500, Math.max(100, body.limit * 3));
  if (body.mode === 'keyword') return db.keyword(k, f, q, body.limit);

  // 单次快照读取用户检索策略：off 模式下无论 hybrid 还是 rerank 均严格降级为纯 PostgreSQL 关键词检索
  const target = await workflow.resolveEmbeddingTarget(f.ownerId);
  if (target.mode === 'off') return db.keyword(k, f, q, body.limit);

  if (body.mode === 'rerank') {
    limitAi(f.ownerId);
    const vecRes = await workflow.embedWithTarget(target, q);
    const [kw, near] = await Promise.all([
      db.keyword(k, f, q, 25),
      db.nearest(k, { ...f, embeddingSpace: vecRes.space }, vecRes.embedding, 25),
    ]);
    const pool = reciprocalRankFusion([kw, near], 25);
    if (pool.length < 10) {
      const listFilter: Record<string, unknown> = { ownerId: f.ownerId };
      if (f.paperId && k !== 'questions') listFilter.paperId = f.paperId;
      if (f.favorite !== undefined) listFilter.favorite = f.favorite;
      if (f.mastered !== undefined) listFilter.mastered = f.mastered;
      if (k === 'questions') {
        if (f.poolStatus) listFilter.poolStatus = f.poolStatus;
        if (f.subject) listFilter.subject = f.subject;
        if (f.kind) listFilter.kind = f.kind;
      }
      const paperQuestionIdSet =
        k === 'questions' && f.paperId
          ? new Set((await db.list('paperItems', { paperId: f.paperId })).map((pi) => pi.questionId))
          : null;
      let extra = (await listLite(db, k, listFilter as Filter<K>)).filter((r) => {
        if (paperQuestionIdSet && !paperQuestionIdSet.has(r.id)) return false;
        if (f.topicId && !('topicIds' in r && r.topicIds.includes(f.topicId))) return false;
        if (
          k === 'questions' &&
          !f.poolStatus &&
          !f.includeIncomplete &&
          'poolStatus' in r &&
          r.poolStatus === 'incomplete'
        ) {
          return false;
        }
        return true;
      });
      if (k === 'mistakes' && (f.classId || f.studentId) && extra.length > 0) {
        const resultIds = extra
          .map((r) => ('questionResultId' in r ? r.questionResultId : null))
          .filter((rid): rid is string => Boolean(rid));
        const sources = await db.mistakeSourcesByResultIds(resultIds, f.ownerId);
        extra = extra.filter((r) => {
          const rid = 'questionResultId' in r ? r.questionResultId : null;
          if (!rid) return false;
          const src = sources.get(rid);
          if (!src) return false;
          if (f.classId && src.classId !== f.classId) return false;
          if (f.studentId && src.studentId !== f.studentId) return false;
          return true;
        });
      }
      const seen = new Set(pool.map((r) => r.id));
      for (const r of extra) {
        if (!seen.has(r.id)) {
          pool.push(r);
          seen.add(r.id);
        }
        if (pool.length >= 25) break;
      }
    }
    if (pool.length <= 1) return pool.slice(0, body.limit);
    try {
      const rankedIds = await workflow.rerank(
        f.ownerId,
        body.q,
        pool.map((r) => ({
          id: r.id,
          title:
            'title' in r
              ? r.title
              : 'no' in r
                ? `第 ${r.no} 题`
                : r.subject
                  ? `[${r.subject}] 题池题`
                  : '题池题',
          text: r.normalizedText || r.stemLatex,
        })),
        body.limit,
        (meta) => recordAiUsage(f.ownerId, meta),
      );
      if (!rankedIds.length) return pool.slice(0, body.limit);
      const byId = new Map(pool.map((r) => [r.id, r]));
      return rankedIds.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r));
    } catch {
      return pool.slice(0, body.limit);
    }
  }

  // hybrid：基于同一 target 快照执行限流判断与向量生成，绝不产生两次配置读取竞态
  if (target.usesExternal) limitAi(f.ownerId);
  const { embedding: vec, space } = await workflow.embedWithTarget(target, q);
  return reciprocalRankFusion(
    await Promise.all([db.keyword(k, f, q, depth), db.nearest(k, { ...f, embeddingSpace: space }, vec, depth)]),
    body.limit,
  );
}
