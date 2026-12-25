import { getSessionEpoch, onSessionEpochBump } from '@/lib/sessionChanges';

export interface StudentAssignmentDraft {
  files: File[];
  note: string;
  scannedOriginals: Map<File, File>;
  failedScans: Map<File, string>;
  resubmitExpanded: boolean;
}

export interface StudentMistakeDraft {
  answer: string;
  note: string;
  imageFile: File | null;
}

interface EpochEntry<T> {
  epoch: number;
  value: T;
}

let observedSessionEpoch = getSessionEpoch();
const assignmentDrafts = new Map<string, EpochEntry<StudentAssignmentDraft>>();
const mistakeDrafts = new Map<string, EpochEntry<StudentMistakeDraft>>();

function syncSessionEpoch(): number {
  const current = getSessionEpoch();
  if (current !== observedSessionEpoch) {
    assignmentDrafts.clear();
    mistakeDrafts.clear();
    observedSessionEpoch = current;
  }
  return current;
}

function makeKey(userId: string | null | undefined, entityId: string): string {
  const uid = userId?.trim() || 'anonymous';
  return `${uid}:${entityId}`;
}

export function getStudentAssignmentDraft(
  userId: string | null | undefined,
  assignmentId: string,
): StudentAssignmentDraft | null {
  const epoch = syncSessionEpoch();
  if (!assignmentId) return null;
  const key = makeKey(userId, assignmentId);
  const entry = assignmentDrafts.get(key);
  if (!entry || entry.epoch !== epoch) {
    assignmentDrafts.delete(key);
    return null;
  }
  return {
    files: [...entry.value.files],
    note: entry.value.note,
    scannedOriginals: new Map(entry.value.scannedOriginals),
    failedScans: new Map(entry.value.failedScans),
    resubmitExpanded: entry.value.resubmitExpanded,
  };
}

export function setStudentAssignmentDraft(
  userId: string | null | undefined,
  assignmentId: string,
  draft: StudentAssignmentDraft,
): void {
  const epoch = syncSessionEpoch();
  if (!assignmentId) return;
  const key = makeKey(userId, assignmentId);
  const isEmpty =
    draft.files.length === 0 &&
    !draft.note &&
    !draft.resubmitExpanded;
  if (isEmpty) {
    assignmentDrafts.delete(key);
    return;
  }
  assignmentDrafts.set(key, {
    epoch,
    value: {
      files: [...draft.files],
      note: draft.note,
      scannedOriginals: new Map(draft.scannedOriginals),
      failedScans: new Map(draft.failedScans),
      resubmitExpanded: draft.resubmitExpanded,
    },
  });
}

export function clearStudentAssignmentDraft(
  userId: string | null | undefined,
  assignmentId: string,
): void {
  syncSessionEpoch();
  if (!assignmentId) return;
  assignmentDrafts.delete(makeKey(userId, assignmentId));
}

export function getStudentMistakeDraft(
  userId: string | null | undefined,
  mistakeId: string,
): StudentMistakeDraft | null {
  const epoch = syncSessionEpoch();
  if (!mistakeId) return null;
  const key = makeKey(userId, mistakeId);
  const entry = mistakeDrafts.get(key);
  if (!entry || entry.epoch !== epoch) {
    mistakeDrafts.delete(key);
    return null;
  }
  return {
    answer: entry.value.answer,
    note: entry.value.note,
    imageFile: entry.value.imageFile,
  };
}

export function setStudentMistakeDraft(
  userId: string | null | undefined,
  mistakeId: string,
  draft: StudentMistakeDraft,
): void {
  const epoch = syncSessionEpoch();
  if (!mistakeId) return;
  const key = makeKey(userId, mistakeId);
  const isEmpty = !draft.answer && !draft.note && !draft.imageFile;
  if (isEmpty) {
    mistakeDrafts.delete(key);
    return;
  }
  mistakeDrafts.set(key, {
    epoch,
    value: {
      answer: draft.answer,
      note: draft.note,
      imageFile: draft.imageFile,
    },
  });
}

export function clearStudentMistakeDraft(
  userId: string | null | undefined,
  mistakeId: string,
): void {
  syncSessionEpoch();
  if (!mistakeId) return;
  mistakeDrafts.delete(makeKey(userId, mistakeId));
}

export function clearAllStudentDrafts(): void {
  assignmentDrafts.clear();
  mistakeDrafts.clear();
  observedSessionEpoch = getSessionEpoch();
}

// 登出、401 失效、切号或跨标签页会话变更时，立即同步清空内存中的敏感答卷照片与草稿，绝不滞留内存
onSessionEpochBump(() => {
  clearAllStudentDrafts();
});
