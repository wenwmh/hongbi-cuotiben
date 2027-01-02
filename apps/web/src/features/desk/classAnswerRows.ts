import type { Submission } from '@hongbi/schema';
import type { CreateSubmissionUploadInput } from '@/lib/api';
import { analyzeClassAnswerImport, getClassAnswerImportPath, matchRosterStudent } from '@/lib/classAnswerImport';
import type { PreparedMultipartFile } from '@/lib/multipartUpload';

type Student = { id: string; username: string; displayName?: string };
const unbound = { id: '', username: '不绑定学生' };

interface PendingAnswer {
  status: 'pending_ack';
  student: Student;
  request: Readonly<Required<CreateSubmissionUploadInput>>;
}

interface ConfirmedAnswer {
  status: 'confirmed';
  student: Student;
  submissionId: string;
  needsRun: boolean;
}

export const INLINE_CREATE_STUDENT_ID = '__create_student__';

export interface AnswerRow {
  key: number;
  files: File[];
  sourceName: string;
  requireConfirmation?: boolean;
  name: string;
  originalName: string;
  extension: string;
  blockedReason?: string;
  state: { status: 'unsent'; studentId?: string; createStudentName?: string } | PendingAnswer | ConfirmedAnswer;
}

function fileNameParts(file: File): { name: string; extension: string } {
  const dot = file.name.lastIndexOf('.');
  const split = dot > 0 ? dot : file.name.length;
  return { name: file.name.slice(0, split), extension: file.name.slice(split) };
}

function parentDirectoryName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

export function createAnswerRow(
  input: File | File[],
  key: number,
  options?: { sourceName?: string; requireConfirmation?: boolean; blockedReason?: string },
): AnswerRow {
  const files = Array.isArray(input) ? input : [input];
  const first = files[0];
  if (!first) throw new Error('答卷至少需要 1 个文件');
  const parts = fileNameParts(first);
  const explicitSourceName = options?.sourceName?.trim();
  const sourceName =
    explicitSourceName ||
    (files.length > 1 ? parentDirectoryName(getClassAnswerImportPath(first)) : '') ||
    parts.name;
  return {
    key,
    files,
    sourceName,
    requireConfirmation: options?.requireConfirmation,
    name: explicitSourceName || parts.name,
    originalName: parts.name,
    extension: parts.extension,
    blockedReason: options?.blockedReason,
    state: { status: 'unsent' },
  };
}

// undefined 表示还需教师选择，空 ID 表示明确选择了不绑定。
export function answerStudent(row: AnswerRow, students: Student[], classId: string): Student | undefined {
  const { state } = row;
  if (state.status !== 'unsent') return state.student;
  if (!classId || state.studentId === '') return unbound;
  if (state.studentId === INLINE_CREATE_STUDENT_ID && row.name.trim()) {
    return { id: INLINE_CREATE_STUDENT_ID, username: row.name.trim(), displayName: row.name.trim() };
  }
  if (state.studentId) return students.find((student) => student.id === state.studentId);
  if (row.requireConfirmation) return undefined;
  const match = matchRosterStudent(row.sourceName, students);
  return match.kind === 'unique' ? match.student : undefined;
}

export function pendingAnswer(
  row: AnswerRow, student: Student, files: PreparedMultipartFile[], requestId: string,
): PendingAnswer {
  return {
    status: 'pending_ack',
    student: { id: student.id, username: student.username, displayName: student.displayName },
    request: { requestId, label: row.name.trim(), studentId: student.id || null, files },
  };
}

export function confirmAnswer(pending: PendingAnswer, submission: Submission, students: Student[]): ConfirmedAnswer {
  const { studentId = pending.request.studentId } = submission;
  let student = pending.student;
  if (studentId !== pending.request.studentId) {
    student = studentId
      ? students.find((item) => item.id === studentId) ?? { id: studentId, username: studentId }
      : unbound;
  }
  return { status: 'confirmed', student, submissionId: submission.id, needsRun: submission.status === 'failed' };
}


export function buildAnswerRows(
  files: File[],
  students: Array<{ id: string; username: string }>,
): AnswerRow[] {
  const analysis = analyzeClassAnswerImport(
    files.map((file) => ({ file, path: getClassAnswerImportPath(file) })),
    students,
  );
  if (!analysis.groups.length) return files.map((file, index) => createAnswerRow(file, index + 1));
  return analysis.groups.map((group, index) =>
    createAnswerRow(
      group.files.map((entry) => entry.file),
      index + 1,
      {
        sourceName: group.sourceName,
        requireConfirmation: group.match.kind !== 'unique' && group.sourceKind === 'directory',
        blockedReason: group.blockedReasons.join('；') || undefined,
      },
    ),
  );
}

export function answerUploadFiles(row: AnswerRow) {
  if (row.files.length !== 1 || row.name.trim() === row.originalName) return row.files;
  const filename = row.name.trim() + row.extension;
  const file = row.files[0];
  return filename === file.name ? row.files : [new File([file], filename, { type: file.type })];
}
