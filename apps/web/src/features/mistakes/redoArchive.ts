import Papa from 'papaparse';
import { api } from '@/lib/api';
import { docxArchive } from '../paper-builder/docxArchive';
import { groupAttempts, historyPaperIds, historyRows, historyTopics } from './assessment';
import { redoWord, scopeTitle, type RedoScope } from './redoWord';

type TopicIndex = Map<string, string[]>;

async function loadTopicTags(paperIds: string[], cache: Map<string, TopicIndex>, signal: AbortSignal) {
  const tags: TopicIndex = new Map();
  for (const id of paperIds) {
    signal.throwIfAborted();
    let index = cache.get(id);
    if (!index) {
      const paper = await api.getPaper(id);
      index = new Map();
      for (const q of paper.questions) {
        index.set(q.id, q.knowledgePoints);
        if (q.questionId) index.set(q.questionId, q.knowledgePoints);
      }
      cache.set(id, index);
    }
    for (const [key, topics] of index) tags.set(key, topics);
  }
  return tags;
}

export async function classRedoArchive(
  classId: string,
  scope: RedoScope,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
) {
  const [students, batches] = await Promise.all([api.listClassStudents(classId), api.listBatchSummaries()]);
  const files = new Map<string, string | Uint8Array<ArrayBuffer>>();
  const summary = [['班级', '姓名', '选题范围', '题数', '错误次数', '练习卷文件', '备注']];
  const paperTags = new Map<string, TopicIndex>();
  let failed = false;
  // Generate one document at a time to bound the number of live canvases and history responses.
  for (const [index, student] of students.entries()) {
    signal.throwIfAborted();
    const name = student.displayName || student.username;
    progress(index, students.length);
    const entry = [scope.className, name, scopeTitle(scope)];
    let count = '';
    let attempts = '';
    try {
      const history = await api.getClassStudentMistakes(classId, student.id);
      signal.throwIfAborted();
      const rows = historyRows(history.items, batches);
      const needTags = scope.topic && rows.some(row => row.topics == null);
      const paperIds = needTags ? historyPaperIds(rows, batches) : [];
      const tags = await loadTopicTags(paperIds, paperTags, signal);
      signal.throwIfAborted();
      const selected = scope.topic ? rows.filter(row => historyTopics(row, tags).includes(scope.topic)) : rows;
      const groups = groupAttempts(selected, scope.range, scope.source, Boolean(scope.includeUndated));
      count = String(groups.length);
      attempts = String(groups.reduce((sum, [, list]) => sum + list.length, 0));
      // ASCII paths work with the existing ZIP writer across Windows locales and disambiguate names.
      const path = groups.length ? String(index + 1).padStart(3, '0') + '.docx' : '';
      const missing = new Set<number>();
      if (groups.length) {
        const questions = groups.map(([, [question]]) => question);
        const doc = await redoWord(name, scope, questions, questionNo => missing.add(questionNo));
        files.set(path, new Uint8Array(await doc.arrayBuffer()));
      }
      const note = missing.size ? `第 ${[...missing].join('、')} 题配图待核对` : '';
      summary.push([...entry, count, attempts, path, note]);
    } catch {
      signal.throwIfAborted();
      failed = true;
      const note = count ? '练习卷生成失败，请核对原题后重试' : '错题或考点读取失败，请重试';
      summary.push([...entry, count, attempts, '', note]);
    }
  }
  signal.throwIfAborted();
  if (!files.size && !failed) throw new Error('全班在当前范围内没有可导出的错题');
  files.set('roster.csv', '\uFEFF' + Papa.unparse(summary, { escapeFormulae: true }));
  return new Blob([docxArchive(files)], { type: 'application/zip' });
}
