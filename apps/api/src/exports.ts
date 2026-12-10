import { randomUUID } from 'node:crypto';
import { isUnlocatedMissedResult } from '@hongbi/pi-grader';
import { csv, naturalQuestionCompare, PDF_BYTES, zip } from '@hongbi/grading-core';
import type { Workflow } from '@hongbi/worker';
import { byOrder } from '@hongbi/worker';
import { normalizeQuestionNo } from '@hongbi/schema';
import type { Batch, DraftStandardQuestion, ErrorTag, PaperQuestion, QuestionResult, Submission } from '@hongbi/schema';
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

const VERDICT_LABEL: Record<QuestionResult['verdict'], string> = {
  correct: '正确',
  partial: '部分分',
  wrong: '错误',
  blank: '未作答',
  review: '待人工核对',
};

function formatNumberCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function escapeHtml(raw: string): string {
  return toWellFormedString(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeZipEntrySegment(raw: string, fallback: string): string {
  const cleaned = toWellFormedString(raw)
    .replace(/\.\.+/g, '_')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[._\s]+|[._\s]+$/g, '');
  if (!cleaned) return fallback;
  return truncateCodePoints(cleaned, 60);
}

function allocateZipKey(entries: Record<string, Buffer>, base: string, ext: string): string {
  const candidate = `${base}${ext}`;
  if (!(candidate in entries)) return candidate;
  let seq = 2;
  while (`${base}_${seq}${ext}` in entries) seq++;
  return `${base}_${seq}${ext}`;
}

export async function exportBatch(
  workflow: Workflow,
  b: Batch,
  format: 'csv' | 'zip',
  mode: ExportPdfMode = 'compact',
) {
  const { db } = workflow.deps;
  const subs = (await db.list('submissions', { batchId: b.id })).sort(
    (x, y) => x.createdAt.localeCompare(y.createdAt) || x.label.localeCompare(y.label) || x.id.localeCompare(y.id),
  );

  // 收集全部已完成答卷的逐题结果，按自然题号动态生成分题得分列
  const resultsBySubId = new Map<string, QuestionResult[]>();
  const questionColumnsMap = new Map<string, { normNo: string; questionNo: string; maxScore: number }>();

  for (const s of subs) {
    if (s.status !== 'done') continue;
    const qrs = (await db.list('questionResults', { submissionId: s.id })).sort(byOrder);
    resultsBySubId.set(s.id, qrs);
    for (const r of qrs) {
      const norm = normalizeQuestionNo(r.questionNo);
      const existing = questionColumnsMap.get(norm);
      if (!existing) {
        questionColumnsMap.set(norm, { normNo: norm, questionNo: r.questionNo, maxScore: r.maxScore });
      } else if (r.maxScore > existing.maxScore) {
        existing.maxScore = r.maxScore;
      }
    }
  }

  const questionColumns = [...questionColumnsMap.values()].sort((a, c) =>
    naturalQuestionCompare(a.questionNo, c.questionNo),
  );

  const header = [
    '答卷',
    '状态',
    '总分',
    '满分',
    '得分率',
    '存疑数',
    '失分题号',
    '高频错因',
    ...questionColumns.map((q) => `第${q.questionNo}题(${formatNumberCompact(q.maxScore)}分)`),
  ];

  const rows = subs.map((s) => {
    const qrs = resultsBySubId.get(s.id) ?? [];
    const byNorm = new Map<string, QuestionResult>();
    const lostNos: string[] = [];
    const tagCounts = new Map<ErrorTag, number>();

    for (const r of qrs) {
      const norm = normalizeQuestionNo(r.questionNo);
      if (!byNorm.has(norm)) byNorm.set(norm, r);
      if (r.verdict !== 'correct') {
        lostNos.push(r.questionNo);
        if (r.errorTag) {
          tagCounts.set(r.errorTag, (tagCounts.get(r.errorTag) ?? 0) + 1);
        }
      }
    }

    lostNos.sort(naturalQuestionCompare);
    const topTags = [...tagCounts.entries()]
      .sort((a, c) => c[1] - a[1])
      .map(([tag, count]) => `${ERROR_TAG_LABEL[tag]}×${count}`)
      .join('；');

    const rate =
      s.totalScore !== null && s.maxScore !== null && s.maxScore > 0
        ? `${((s.totalScore / s.maxScore) * 100).toFixed(1)}%`
        : '';

    const perQuestionCells = questionColumns.map((col) => {
      const hit = byNorm.get(col.normNo);
      if (!hit) return '';
      return hit.score !== null ? hit.score : '待核';
    });

    return [
      s.label,
      s.status,
      s.totalScore,
      s.maxScore,
      rate,
      s.needsReviewCount,
      lostNos.join('、'),
      topTags,
      ...perQuestionCells,
    ];
  });

  const summary = csv([header, ...rows]);
  if (format === 'csv') return summary;

  const entries: Record<string, Buffer> = { 'grades.csv': Buffer.from(summary, 'utf8') };
  const doneSubs = subs.filter((s: Submission) => s.status === 'done');
  const padWidth = Math.max(2, String(doneSubs.length).length);
  let size = entries['grades.csv'].length;
  for (let i = 0; i < doneSubs.length; i++) {
    const s = doneSubs[i];
    const pdf = await exportPdf(workflow, s.id, mode);
    size += pdf.length;
    requireState(size < 128_000_000, '批量导出超出大小限制，请分卷下载');
    const idx = String(i + 1).padStart(padWidth, '0');
    const safeName = sanitizeZipEntrySegment(s.label, s.id);
    const filename = allocateZipKey(entries, `${idx}_${safeName}`, '.pdf');
    entries[filename] = pdf;
  }
  return zip(entries);
}

interface MistakeWorksheetItem {
  result: QuestionResult;
  stemLatex: string;
  answerLatex: string;
  analysisLatex: string;
  rubricSummary: string[];
}

function buildStudentMistakeHtml(
  batchTitle: string,
  sub: Submission,
  items: MistakeWorksheetItem[],
  generatedDate: string,
): string {
  const safeBatchTitle = escapeHtml(batchTitle);
  const safeStudent = escapeHtml(sub.label);
  const scoreSummary =
    sub.totalScore !== null && sub.maxScore !== null
      ? `${formatNumberCompact(sub.totalScore)} / ${formatNumberCompact(sub.maxScore)} 分`
      : '待核定';

  const questionCards = items
    .map((item, idx) => {
      const r = item.result;
      const verdictText = `${VERDICT_SYMBOL[r.verdict]} ${VERDICT_LABEL[r.verdict]}`;
      const tagHtml = r.errorTag
        ? `<span class="badge badge-tag">${escapeHtml(ERROR_TAG_LABEL[r.errorTag])}</span>`
        : '';
      const stemBlock = item.stemLatex
        ? `<div class="section"><div class="section-label">原题题干</div><div class="math-block">${escapeHtml(item.stemLatex)}</div></div>`
        : `<div class="section"><div class="section-label">原题题干</div><div class="muted">（未关联结构化题干，请对照原卷第 ${r.page} 页）</div></div>`;

      const stepsHtml =
        r.studentSteps.length > 0
          ? `<ol class="step-list">${r.studentSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>`
          : '';
      const studentBlock =
        r.studentAnswerLatex || stepsHtml
          ? `<div class="section"><div class="section-label">原错解记录</div>${
              r.studentAnswerLatex
                ? `<div class="wrong-box">${escapeHtml(r.studentAnswerLatex)}</div>`
                : ''
            }${stepsHtml}</div>`
          : '';

      const lostSteps = r.stepScores.filter((s) => s.score < s.maxScore);
      const lostStepsHtml =
        lostSteps.length > 0
          ? `<ul class="rubric-loss">${lostSteps
              .map(
                (s) =>
                  `<li><strong>${escapeHtml(s.step)}</strong>（${formatNumberCompact(s.score)}/${formatNumberCompact(s.maxScore)} 分）${
                    s.note ? `：${escapeHtml(s.note)}` : ''
                  }</li>`,
              )
              .join('')}</ul>`
          : '';
      const commentBlock =
        r.comment || lostStepsHtml
          ? `<div class="section"><div class="section-label">批改评语与扣分点</div>${
              r.comment ? `<p class="comment-text">${escapeHtml(r.comment)}</p>` : ''
            }${lostStepsHtml}</div>`
          : '';

      return `<article class="q-card">
  <div class="q-head">
    <div class="q-title">
      <span class="q-index">${idx + 1}.</span>
      <span class="q-no">第 ${escapeHtml(r.questionNo)} 题</span>
      <span class="badge badge-page">原卷 P${r.page}</span>
      <span class="badge badge-verdict">${escapeHtml(verdictText)}</span>
      ${tagHtml}
    </div>
    <div class="q-score">${formatNumberCompact(r.score)} / ${formatNumberCompact(r.maxScore)} 分</div>
  </div>
  ${stemBlock}
  ${studentBlock}
  ${commentBlock}
  <div class="redo-box">
    <div class="redo-label">订正与重做区</div>
  </div>
</article>`;
    })
    .join('\n');

  const answerItems = items
    .map((item, idx) => {
      const r = item.result;
      const ans = item.answerLatex ? escapeHtml(item.answerLatex) : '（暂无标准答案，请以课堂讲解为准）';
      const analysis = item.analysisLatex
        ? `<div class="ans-sub"><strong>解析：</strong>${escapeHtml(item.analysisLatex)}</div>`
        : '';
      const rubric =
        item.rubricSummary.length > 0
          ? `<ul class="ans-rubric">${item.rubricSummary.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
          : '';
      return `<div class="ans-item">
  <div class="ans-title">${idx + 1}. 第 ${escapeHtml(r.questionNo)} 题（满分 ${formatNumberCompact(r.maxScore)} 分）</div>
  <div class="ans-main"><strong>参考答案：</strong>${ans}</div>
  ${analysis}
  ${rubric}
</div>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeStudent} · ${safeBatchTitle} 错题巩固卷</title>
<style>
  :root {
    --ink: #0F172A;
    --ink-2: #475569;
    --ink-3: #64748B;
    --brand: #1D4ED8;
    --brand-tint: #EFF5FF;
    --wrong: #C83E2B;
    --wrong-tint: #FEF2F2;
    --border: #DCE3EE;
    --bg: #F5F7FA;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    background: var(--bg);
    color: var(--ink);
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    line-height: 1.65;
    font-size: 14px;
  }
  .sheet {
    max-width: 820px;
    margin: 0 auto;
    background: #FFFFFF;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 28px 32px;
  }
  .doc-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    border-bottom: 2px solid var(--brand);
    padding-bottom: 14px;
    margin-bottom: 20px;
  }
  .doc-title { margin: 0; font-size: 20px; font-weight: 700; color: var(--ink); }
  .doc-sub { margin: 4px 0 0; font-size: 12px; color: var(--ink-2); }
  .doc-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    font-size: 12px;
    color: var(--ink-2);
    text-align: right;
  }
  .doc-meta strong { color: var(--ink); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .q-card {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    margin-bottom: 16px;
    break-inside: avoid;
  }
  .q-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 8px;
    margin-bottom: 10px;
  }
  .q-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .q-index { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink-3); font-weight: 600; }
  .q-no { font-weight: 700; font-size: 15px; color: var(--ink); }
  .q-score {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-weight: 700;
    color: var(--wrong);
    font-size: 13px;
  }
  .badge {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid var(--border);
  }
  .badge-page { background: #F8FAFD; color: var(--ink-2); }
  .badge-verdict { background: var(--wrong-tint); color: var(--wrong); border-color: #FECACA; }
  .badge-tag { background: var(--brand-tint); color: var(--brand); border-color: #BFDBFE; }
  .section { margin-bottom: 10px; }
  .section-label { font-size: 11px; font-weight: 600; color: var(--ink-3); margin-bottom: 3px; }
  .math-block {
    background: #F8FAFD;
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 8px 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .wrong-box {
    background: var(--wrong-tint);
    border-left: 3px solid var(--wrong);
    border-radius: 3px;
    padding: 6px 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .step-list, .rubric-loss, .ans-rubric { margin: 6px 0 0; padding-left: 20px; font-size: 13px; color: var(--ink-2); }
  .comment-text { margin: 0; color: var(--ink-2); white-space: pre-wrap; }
  .muted { color: var(--ink-3); font-size: 12px; }
  .redo-box {
    margin-top: 12px;
    min-height: 116px;
    border: 1px dashed #94A3B8;
    border-radius: 4px;
    padding: 8px 10px;
    background: repeating-linear-gradient(
      to bottom,
      transparent 0,
      transparent 27px,
      #EEF2F7 27px,
      #EEF2F7 28px
    );
  }
  .redo-label { font-size: 11px; color: var(--ink-3); background: #FFFFFF; display: inline-block; padding: 0 4px; }
  .answer-appendix {
    margin-top: 24px;
    border-top: 2px dashed var(--border);
    padding-top: 16px;
  }
  .answer-appendix summary {
    cursor: pointer;
    font-weight: 700;
    color: var(--brand);
    font-size: 14px;
    margin-bottom: 12px;
  }
  .ans-item {
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 10px 12px;
    margin-bottom: 10px;
    background: #F8FAFD;
    break-inside: avoid;
  }
  .ans-title { font-weight: 700; font-size: 13px; margin-bottom: 4px; }
  .ans-main, .ans-sub { font-size: 13px; color: var(--ink-2); white-space: pre-wrap; word-break: break-word; }
  .ans-sub { margin-top: 4px; }
  .toolbar {
    max-width: 820px;
    margin: 0 auto 12px;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .print-btn {
    border: 1px solid var(--brand);
    background: var(--brand);
    color: #FFFFFF;
    border-radius: 4px;
    padding: 6px 14px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  @page { size: A4; margin: 14mm; }
  @media print {
    body { background: #FFFFFF; padding: 0; }
    .toolbar { display: none; }
    .sheet { border: none; padding: 0; max-width: none; }
    .answer-appendix { page-break-before: always; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <button type="button" class="print-btn" onclick="window.print()">打印 / 另存为 A4 PDF</button>
  </div>
  <main class="sheet">
    <header class="doc-header">
      <div>
        <h1 class="doc-title">${safeStudent} · 个人错题巩固卷</h1>
        <p class="doc-sub">来源批次：${safeBatchTitle} · 导出日期：${escapeHtml(generatedDate)}</p>
      </div>
      <div class="doc-meta">
        <span>原卷得分：<strong>${escapeHtml(scoreSummary)}</strong></span>
        <span>错题数：<strong>${items.length} 题</strong></span>
      </div>
    </header>
    <section>
      ${questionCards}
    </section>
    <details class="answer-appendix" open>
      <summary>参考答案与采分点解析（可打印附后或折叠自测）</summary>
      ${answerItems}
    </details>
  </main>
</body>
</html>
`;
}

function buildStudentMistakeMarkdown(
  batchTitle: string,
  sub: Submission,
  items: MistakeWorksheetItem[],
  generatedDate: string,
): string {
  const scoreSummary =
    sub.totalScore !== null && sub.maxScore !== null
      ? `${formatNumberCompact(sub.totalScore)} / ${formatNumberCompact(sub.maxScore)} 分`
      : '待核定';
  const lines: string[] = [
    `# ${sub.label} · 个人错题巩固卷`,
    '',
    `- 来源批次：${batchTitle}`,
    `- 原卷得分：${scoreSummary}`,
    `- 错题数量：${items.length} 题`,
    `- 导出日期：${generatedDate}`,
    '',
    '---',
    '',
  ];

  items.forEach((item, idx) => {
    const r = item.result;
    const tagStr = r.errorTag ? ` · 错因：${ERROR_TAG_LABEL[r.errorTag]}` : '';
    lines.push(
      `## ${idx + 1}. 第 ${r.questionNo} 题（${formatNumberCompact(r.score)}/${formatNumberCompact(r.maxScore)} 分 · ${VERDICT_LABEL[r.verdict]}${tagStr} · 原卷 P${r.page}）`,
      '',
    );
    lines.push('**原题题干：**', item.stemLatex || `（请对照原卷第 ${r.page} 页）`, '');
    if (r.studentAnswerLatex) {
      lines.push('**原错解：**', r.studentAnswerLatex, '');
    }
    if (r.studentSteps.length > 0) {
      lines.push('**手写过程记录：**');
      r.studentSteps.forEach((step, sIdx) => lines.push(`${sIdx + 1}. ${step}`));
      lines.push('');
    }
    if (r.comment) {
      lines.push(`**批改评语：** ${r.comment}`, '');
    }
    const lostSteps = r.stepScores.filter((s) => s.score < s.maxScore);
    if (lostSteps.length > 0) {
      lines.push('**失分采分点：**');
      for (const s of lostSteps) {
        lines.push(
          `- ${s.step}（${formatNumberCompact(s.score)}/${formatNumberCompact(s.maxScore)} 分）${s.note ? `：${s.note}` : ''}`,
        );
      }
      lines.push('');
    }
    lines.push('**订正作答：**', '', '> （请在此处重新书写完整解答过程）', '', '---', '');
  });

  lines.push('## 附：参考答案与采分点解析', '');
  items.forEach((item, idx) => {
    const r = item.result;
    lines.push(`### ${idx + 1}. 第 ${r.questionNo} 题（满分 ${formatNumberCompact(r.maxScore)} 分）`);
    lines.push(`- **参考答案：** ${item.answerLatex || '（暂无标准答案，请以课堂讲解为准）'}`);
    if (item.analysisLatex) {
      lines.push(`- **解析：** ${item.analysisLatex}`);
    }
    if (item.rubricSummary.length > 0) {
      lines.push('- **采分点参考：**');
      item.rubricSummary.forEach((line) => lines.push(`  - ${line}`));
    }
    lines.push('');
  });

  return lines.join('\n');
}

export async function exportBatchMistakeWorksheets(workflow: Workflow, b: Batch): Promise<Buffer> {
  const { db } = workflow.deps;
  const doneSubs = (await db.list('submissions', { batchId: b.id, status: 'done' })).sort(
    (x, y) => x.createdAt.localeCompare(y.createdAt) || x.label.localeCompare(y.label) || x.id.localeCompare(y.id),
  );

  const paperQuestions: PaperQuestion[] = b.paperId
    ? await db.list('paperQuestions', { paperId: b.paperId })
    : [];
  const pqById = new Map(paperQuestions.map((q) => [q.id, q]));
  const pqByNo = new Map(paperQuestions.map((q) => [normalizeQuestionNo(q.no), q]));
  const dqByNo = new Map<string, DraftStandardQuestion>(
    (b.draftStandard?.questions ?? []).map((q) => [normalizeQuestionNo(q.no), q]),
  );

  const studentBundles: Array<{ sub: Submission; items: MistakeWorksheetItem[] }> = [];
  const questionLossTracker = new Map<
    string,
    { questionNo: string; wrongCount: number; totalCount: number; tagCounts: Map<ErrorTag, number> }
  >();

  for (const sub of doneSubs) {
    const results = (await db.list('questionResults', { submissionId: sub.id })).sort(byOrder);
    const lostItems: MistakeWorksheetItem[] = [];

    for (const r of results) {
      const norm = normalizeQuestionNo(r.questionNo);
      const qTrack = questionLossTracker.get(norm) ?? {
        questionNo: r.questionNo,
        wrongCount: 0,
        totalCount: 0,
        tagCounts: new Map<ErrorTag, number>(),
      };
      qTrack.totalCount += 1;

      if (r.verdict !== 'correct') {
        qTrack.wrongCount += 1;
        if (r.errorTag) {
          qTrack.tagCounts.set(r.errorTag, (qTrack.tagCounts.get(r.errorTag) ?? 0) + 1);
        }

        const pq = (r.paperQuestionId ? pqById.get(r.paperQuestionId) : undefined) ?? pqByNo.get(norm) ?? null;
        const dq = pq ? null : (dqByNo.get(norm) ?? null);
        const stemLatex =
          pq?.stemLatex?.trim() || r.wrongExcerptLatex?.trim() || dq?.stemLatex?.trim() || '';
        const answerLatex = pq?.answerLatex?.trim() || dq?.answerLatex?.trim() || '';
        const analysisLatex = pq?.analysisLatex?.trim() || dq?.analysisLatex?.trim() || '';
        const rubric = pq?.rubric?.length ? pq.rubric : (dq?.rubric ?? []);
        const rubricSummary = rubric.map((rb) =>
          rb.rule.trim()
            ? `${rb.step}（${formatNumberCompact(rb.points)} 分：${rb.rule.trim()}）`
            : `${rb.step}（${formatNumberCompact(rb.points)} 分）`,
        );

        lostItems.push({
          result: r,
          stemLatex,
          answerLatex,
          analysisLatex,
          rubricSummary,
        });
      }

      questionLossTracker.set(norm, qTrack);
    }

    if (lostItems.length > 0) {
      studentBundles.push({ sub, items: lostItems });
    }
  }

  requireState(studentBundles.length > 0, '当前批次尚无可导出的失分错题');

  const generatedDate = new Date().toISOString().slice(0, 10);
  const top5 = [...questionLossTracker.values()]
    .filter((q) => q.wrongCount > 0)
    .sort(
      (a, c) =>
        c.wrongCount / Math.max(1, c.totalCount) - a.wrongCount / Math.max(1, a.totalCount) ||
        c.wrongCount - a.wrongCount ||
        naturalQuestionCompare(a.questionNo, c.questionNo),
    )
    .slice(0, 5);

  const totalLostInstances = studentBundles.reduce((sum, bundle) => sum + bundle.items.length, 0);
  const summaryLines = [
    `${b.title} · 全班个人错题巩固卷汇总说明`,
    '================================================',
    `导出日期：${generatedDate}`,
    `已完成批改人数：${doneSubs.length} 人`,
    `生成错题卷人数：${studentBundles.length} 人（共收录 ${totalLostInstances} 道次失分错题）`,
    '',
    '全班最高频失分 Top 5 题：',
    ...(top5.length > 0
      ? top5.map((q, idx) => {
          const pct = Math.round((q.wrongCount / Math.max(1, q.totalCount)) * 100);
          const topTag = [...q.tagCounts.entries()].sort((a, c) => c[1] - a[1])[0];
          const tagNote = topTag ? `，高频错因：${ERROR_TAG_LABEL[topTag[0]]}（${topTag[1]}人次）` : '';
          return `  ${idx + 1}. 第 ${q.questionNo} 题：失分 ${q.wrongCount}/${q.totalCount} 人（${pct}%）${tagNote}`;
        })
      : ['  暂无失分题目']),
    '',
    '文件使用说明：',
    '- *_错题巩固卷.html：自包含排版文件，双击即可用浏览器打开，点击右上角「打印 / 另存为 A4 PDF」直接下发学生。',
    '- *_错题巩固卷.md：纯文本 Markdown 版本，便于导入笔记或二次编辑整理。',
    '',
  ];

  const entries: Record<string, Buffer> = {
    '00_全班错题汇总说明.txt': Buffer.from(summaryLines.join('\r\n'), 'utf8'),
  };
  let totalBytes = entries['00_全班错题汇总说明.txt'].length;
  const padWidth = Math.max(2, String(studentBundles.length).length);

  for (let i = 0; i < studentBundles.length; i++) {
    const { sub, items } = studentBundles[i];
    const idx = String(i + 1).padStart(padWidth, '0');
    const safeName = sanitizeZipEntrySegment(sub.label, sub.id);
    const base = `${idx}_${safeName}_错题巩固卷`;

    const htmlBuf = Buffer.from(buildStudentMistakeHtml(b.title, sub, items, generatedDate), 'utf8');
    const mdBuf = Buffer.from(buildStudentMistakeMarkdown(b.title, sub, items, generatedDate), 'utf8');
    totalBytes += htmlBuf.length + mdBuf.length;
    requireState(totalBytes < 128_000_000, '错题巩固卷批量导出超出大小限制，请分批下载');

    const htmlKey = allocateZipKey(entries, base, '.html');
    const mdBase = htmlKey.slice(0, -'.html'.length);
    entries[htmlKey] = htmlBuf;
    entries[`${mdBase}.md`] = mdBuf;
  }

  return zip(entries);
}
