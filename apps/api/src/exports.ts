import { randomUUID } from 'node:crypto';
import { isUnlocatedMissedResult } from '@hongbi/pi-grader';
import { csv, PDF_BYTES, zip } from '@hongbi/grading-core';
import type { Workflow } from '@hongbi/worker';
import { byOrder } from '@hongbi/worker';
import type { Batch, ErrorTag, QuestionResult, Submission } from '@hongbi/schema';
import { exists, requireState } from './context.js';

export type ExportPdfMode = 'compact' | 'detailed';

const VERDICT_SYMBOL: Record<QuestionResult['verdict'], string> = {
  correct: '✓',
  partial: '△',
  wrong: '×',
  blank: '×',
  review: '?',
};

const ERROR_TAG_LABEL: Record<ErrorTag, string> = {
  calculation: '计算错误',
  concept: '概念/公式错误',
  reading: '审题偏差',
  case_miss: '漏讨论/漏解',
  strategy: '思路受阻',
  blank: '未作答',
  other: '其他问题',
};

function firstSentence(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const seg = cleaned.split(/[。！？\n;；]/).find((s) => s.trim().length > 0);
  return (seg ?? cleaned).trim();
}

function toWellFormedString(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
}

function truncateCodePoints(text: string, maxChars: number, ellipsis = false): string {
  const clean = toWellFormedString(text);
  const cps = [...clean];
  if (cps.length <= maxChars) return clean;
  return ellipsis ? cps.slice(0, maxChars - 1).join('') + '…' : cps.slice(0, maxChars).join('');
}

function formatAnnotationText(r: QuestionResult, mode: ExportPdfMode): string {
  const head = `${VERDICT_SYMBOL[r.verdict]} ${r.questionNo}：${r.score ?? '待核'}/${r.maxScore}`;
  if (mode === 'compact' || r.verdict === 'correct') {
    return truncateCodePoints(head, 150);
  }
  const lostSteps = r.stepScoresOverridden
    ? []
    : r.stepScores.filter((s) => s.score < s.maxScore);
  let reason = '';
  if (lostSteps.length > 0) {
    const firstLost = lostSteps[0];
    const note = firstSentence(firstLost.note);
    reason = note ? `${firstLost.step}（${note}）` : `${firstLost.step}（${firstLost.score}/${firstLost.maxScore}）`;
  } else {
    reason = firstSentence(r.comment);
  }
  const tagText = r.errorTag ? `[${ERROR_TAG_LABEL[r.errorTag]}]` : '';
  const detail = [tagText, reason].filter(Boolean).join(' ');
  const full = detail ? `${head}｜${detail}` : head;
  return truncateCodePoints(full, 150, true);
}

export async function exportPdf(workflow: Workflow, id: string, mode: ExportPdfMode = 'compact') {
  const { db, storage, py } = workflow.deps;
  const cacheField = mode === 'detailed' ? 'exportDetailedKey' : 'exportKey';
  const { sub, results } = await db.transaction(async (tx) => {
    const sub = exists(await tx.lock('submissions', id));
    requireState(sub.status === 'done', '批改尚未完成');
    return { sub, results: (await tx.list('questionResults', { submissionId: id })).sort(byOrder) };
  });
  const cachedKey = sub[cacheField];
  const cachePrefix = `exports/${id}/`;
  if (cachedKey && (cachedKey.startsWith(`${cachePrefix}${mode}-`) || !results.some(isUnlocatedMissedResult))) {
    let cached: Buffer;
    try {
      cached = await storage.get(cachedKey);
    } catch (e) {
      // A concurrent edit may have retired this exact PDF after the snapshot.
      requireState((await db.get('submissions', id))?.[cacheField] === cachedKey, '答卷已更新，请重新导出');
      throw e;
    }
    // 成功读到旧字节也不代表仍可返回：缓存读取期间改分会清空该模式的缓存键
    const stillCurrent = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', id);
      if (!live || live.status !== 'done' || live.updatedAt !== sub.updatedAt || live[cacheField] !== cachedKey) {
        return false;
      }
      const current = (await tx.list('questionResults', { submissionId: id })).sort(byOrder);
      return JSON.stringify(current) === JSON.stringify(results);
    });
    requireState(stillCurrent, '答卷已更新，请重新导出');
    return cached;
  }
  const documents: Buffer[] = [];
  let offset = 0,
    annotatedBytes = 0;
  for (const file of sub.sourceFiles) {
    const input = await storage.get(file.key),
      pages = sub.sourceFiles.length === 1 ? sub.pageCount : await py.pageCount(input, file.mime);
    const marks = results
      .filter((r) => !isUnlocatedMissedResult(r) && r.page > offset && r.page <= offset + pages)
      .map((r) => ({
        page: r.page - offset,
        anchorY: r.anchorY ?? undefined,
        text: formatAnnotationText(r, mode),
      }));
    documents.push(
      await py.annotate(
        input,
        file.mime,
        marks,
        offset === 0 ? `总分：${sub.totalScore ?? '待核'}/${sub.maxScore ?? '—'}` : undefined,
      ),
    );
    annotatedBytes += documents.at(-1)!.length;
    requireState(annotatedBytes <= PDF_BYTES, '批注 PDF 超出大小限制');
    offset += pages;
  }
  const output = documents.length === 1 ? documents[0] : await py.merge(documents);
  const key = `${cachePrefix}${mode}-${randomUUID()}.pdf`;
  await storage.put(key, output);
  let outcome: 'saved' | 'concurrent_same_version' | 'stale';
  try {
    outcome = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', id);
      if (!live || live.updatedAt !== sub.updatedAt || live.status !== 'done') return 'stale' as const;
      // Two changes may share the same millisecond. Never cache or return a stale score sheet.
      const current = (await tx.list('questionResults', { submissionId: id })).sort(byOrder);
      if (JSON.stringify(current) !== JSON.stringify(results)) return 'stale' as const;
      if (live[cacheField] !== cachedKey) return 'concurrent_same_version' as const;
      await tx.put('submissions', { ...live, [cacheField]: key });
      return 'saved' as const;
    });
  } catch (err) {
    await storage.delete(key).catch(() => {});
    throw err;
  }
  if (outcome === 'saved' && cachedKey) await storage.delete(cachedKey).catch(() => {});
  if (outcome !== 'saved') {
    await storage.delete(key).catch(() => {});
  }
  requireState(outcome !== 'stale', '答卷已更新，请重新导出');
  return output;
}

export async function exportBatch(
  workflow: Workflow,
  b: Batch,
  format: 'csv' | 'zip',
  mode: ExportPdfMode = 'compact',
) {
  const subs = await workflow.deps.db.list('submissions', { batchId: b.id });
  const summary = csv([
    ['答卷', '状态', '总分', '满分', '存疑数'],
    ...subs.map((s) => [s.label, s.status, s.totalScore, s.maxScore, s.needsReviewCount]),
  ]);
  if (format === 'csv') return summary;
  const entries: Record<string, Buffer> = { 'grades.csv': Buffer.from(summary) };
  let size = 0;
  for (const s of subs.filter((s: Submission) => s.status === 'done')) {
    const pdf = await exportPdf(workflow, s.id, mode);
    size += pdf.length;
    requireState(size < 128_000_000, '批量导出超出大小限制，请分卷下载');
    entries[s.id + '.pdf'] = pdf;
  }
  return zip(entries);
}
