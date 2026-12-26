import type { Submission } from '@hongbi/schema';
import type { CreateSubmissionUploadInput } from '@/lib/api';
import { matchStudentFromFilename } from '@/lib/files';
import type { PreparedMultipartFile } from '@/lib/multipartUpload';

type Student = { id: string; username: string };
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

export interface AnswerRow {
  key: number;
  file: File;
  name: string;
  extension: string;
  state: { status: 'unsent'; studentId?: string } | PendingAnswer | ConfirmedAnswer;
}

export function createAnswerRow(file: File, key: number): AnswerRow {
  const dot = file.name.lastIndexOf('.');
  const split = dot > 0 ? dot : file.name.length;
  return {
    key, file, name: file.name.slice(0, split), extension: file.name.slice(split),
    state: { status: 'unsent' },
  };
}

// undefined 表示还需教师选择，空 ID 表示明确选择了不绑定。
export function answerStudent(row: AnswerRow, students: Student[], classId: string): Student | undefined {
  const { state } = row;
  if (state.status !== 'unsent') return state.student;
  if (!classId || state.studentId === '') return unbound;
  if (state.studentId) return students.find((student) => student.id === state.studentId);
  const match = matchStudentFromFilename(row.name.trim() + row.extension, students);
  return match.kind === 'unique' ? match.student : undefined;
}

export function pendingAnswer(
  row: AnswerRow, student: Student, files: PreparedMultipartFile[], requestId: string,
): PendingAnswer {
  return {
    status: 'pending_ack',
    student: { id: student.id, username: student.username },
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
