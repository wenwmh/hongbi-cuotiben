import Papa from 'papaparse';
import { api } from '@/lib/api';
import { docxArchive } from '../paper-builder/docxArchive';
import { groupAttempts, historyRows } from './assessment';
import { redoWord, scopeTitle, type RedoScope } from './redoWord';

export async function classRedoArchive(
  classId: string,
  scope: RedoScope,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
) {
  const [students, batches] = await Promise.all([api.listClassStudents(classId), api.listBatchSummaries()]);
  const files = new Map<string, string | Uint8Array<ArrayBuffer>>();
  const summary = [['班级', '姓名', '选题范围', '题数', '错误次数', '练习卷文件']];
  // Generate one document at a time to bound the number of live canvases and history responses.
  for (const [index, student] of students.entries()) {
    signal.throwIfAborted();
    const name = student.displayName || student.username;
    progress(index, students.length);
    const history = await api.getClassStudentMistakes(classId, student.id);
    signal.throwIfAborted();
    const rows = historyRows(history.items, batches);
    const groups = groupAttempts(rows.filter(row => !scope.topic || row.topics?.includes(scope.topic)),
      scope.range, scope.source);
    // ASCII paths work with the existing ZIP writer across Windows locales and disambiguate names.
    const path = groups.length ? String(index + 1).padStart(3, '0') + '.docx' : '';
    if (groups.length) {
      const doc = await redoWord(name, scope, groups.map(([, [question]]) => question));
      files.set(path, new Uint8Array(await doc.arrayBuffer()));
    }
    const attempts = groups.reduce((sum, [, list]) => sum + list.length, 0);
    summary.push([scope.className, name, scopeTitle(scope), String(groups.length), String(attempts), path]);
  }
  signal.throwIfAborted();
  if (!files.size) throw new Error('全班在当前范围内没有可导出的错题');
  files.set('roster.csv', '\uFEFF' + Papa.unparse(summary, { escapeFormulae: true }));
  return new Blob([docxArchive(files)], { type: 'application/zip' });
}
