import { randomUUID } from 'node:crypto';
import { csv, PDF_BYTES, zip } from '@hongbi/grading-core';
import type { Workflow } from '@hongbi/worker';
import { byOrder } from '@hongbi/worker';
import type { Batch, Submission } from '@hongbi/schema';
import { exists, requireState } from './context.js';
export async function exportPdf(workflow: Workflow, id: string) {
  const { db, storage, py } = workflow.deps;
  const { sub, results } = await db.transaction(async (tx) => {
    const sub = exists(await tx.lock('submissions', id));
    requireState(sub.status === 'done', '批改尚未完成');
    return { sub, results: (await tx.list('questionResults', { submissionId: id })).sort(byOrder) };
  });
  if (sub.exportKey) {
    try {
      return await storage.get(sub.exportKey);
    } catch (e) {
      // A concurrent edit may have retired this exact PDF after the snapshot.
      requireState((await db.get('submissions', id))?.exportKey === sub.exportKey, '答卷已更新，请重新导出');
      throw e;
    }
  }
  const documents: Buffer[] = [];
  let offset = 0,
    annotatedBytes = 0;
  for (const file of sub.sourceFiles) {
    const input = await storage.get(file.key),
      pages = sub.sourceFiles.length === 1 ? sub.pageCount : await py.pageCount(input, file.mime);
    const marks = results
      .filter((r) => r.page > offset && r.page <= offset + pages)
      .map((r) => ({
        page: r.page - offset,
        anchorY: r.anchorY ?? undefined,
        text: (
          { correct: '✓', partial: '△', wrong: '×', blank: '×', review: '?' }[r.verdict] +
          ` ${r.questionNo}：${r.score ?? '待核'}/${r.maxScore}`
        ).slice(0, 150),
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
  const key = `exports/${id}/${randomUUID()}.pdf`;
  await storage.put(key, output);
  const kept = await db.transaction(async (tx) => {
    const live = await tx.lock('submissions', id);
    if (!live || live.updatedAt !== sub.updatedAt || live.exportKey || live.status !== 'done') return false;
    // Two changes may share the same millisecond. Never cache a stale score sheet.
    const current = (await tx.list('questionResults', { submissionId: id })).sort(byOrder);
    if (JSON.stringify(current) !== JSON.stringify(results)) return false;
    await tx.put('submissions', { ...live, exportKey: key });
    return true;
  });
  if (!kept) await storage.delete(key);
  return output;
}
export async function exportBatch(workflow: Workflow, b: Batch, format: 'csv' | 'zip') {
  const subs = await workflow.deps.db.list('submissions', { batchId: b.id });
  const summary = csv([
    ['答卷', '状态', '总分', '满分', '存疑数'],
    ...subs.map((s) => [s.label, s.status, s.totalScore, s.maxScore, s.needsReviewCount]),
  ]);
  if (format === 'csv') return summary;
  const entries: Record<string, Buffer> = { 'grades.csv': Buffer.from(summary) };
  let size = 0;
  for (const s of subs.filter((s: Submission) => s.status === 'done')) {
    const pdf = await exportPdf(workflow, s.id);
    size += pdf.length;
    requireState(size < 128_000_000, '批量导出超出大小限制，请分卷下载');
    entries[s.id + '.pdf'] = pdf;
  }
  return zip(entries);
}
