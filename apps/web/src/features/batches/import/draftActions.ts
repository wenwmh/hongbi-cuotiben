import { defaultMergedLabel } from '@/lib/classAnswerImport';
import { mergeReorderedItems, validateFileGroup } from '@/lib/files';

export interface DraftFileEntry {
  sourceId: string;
  file: File;
}

export interface PendingSubmissionDraft {
  localId: string;
  entries: DraftFileEntry[];
  label: string;
  studentId: string;
  confirmedUnbound: boolean;
  /** 班级模式下：选择按当前答卷姓名自动新建本班学生并绑定 */
  createMissingStudent?: boolean;
  matchNote: string;
  needsDecision: boolean;
  matchKind?: 'unique' | 'confirm' | 'none';
  blockedReason?: string;
  frozen?: boolean;
}

export function getGroupBlockedReason(files: File[]): string | undefined {
  const validation = validateFileGroup(files);
  return validation.ok ? undefined : validation.error;
}

export function moveDraftEntry(
  prev: PendingSubmissionDraft[],
  localId: string,
  index: number,
  delta: -1 | 1,
): PendingSubmissionDraft[] {
  return prev.map((d) => {
    if (d.localId !== localId || d.frozen) return d;
    const target = index + delta;
    if (target < 0 || target >= d.entries.length) return d;
    const nextEntries = [...d.entries];
    [nextEntries[index], nextEntries[target]] = [nextEntries[target], nextEntries[index]];
    return { ...d, entries: nextEntries };
  });
}

export function removeDraftEntry(
  prev: PendingSubmissionDraft[],
  localId: string,
  index: number,
  hasClass: boolean,
): PendingSubmissionDraft[] {
  return prev.map((d) => {
    if (d.localId !== localId || d.entries.length <= 1 || d.frozen) return d;
    const nextEntries = d.entries.filter((_, i) => i !== index);
    return {
      ...d,
      entries: nextEntries,
      blockedReason: getGroupBlockedReason(nextEntries.map((entry) => entry.file)),
      matchNote:
        !hasClass && nextEntries.length > 1
          ? `整卷合并（共 ${nextEntries.length} 个文件一次交由 AI）`
          : d.matchNote,
    };
  });
}

export function reorderDraftEntries(
  prev: PendingSubmissionDraft[],
  localId: string,
  orderedFiles: File[],
): PendingSubmissionDraft[] {
  return prev.map((d) => {
    if (d.localId !== localId || d.frozen) return d;
    const entryByFile = new Map(d.entries.map((e) => [e.file, e]));
    const orderedEntries = orderedFiles
      .map((f) => entryByFile.get(f))
      .filter((e): e is DraftFileEntry => Boolean(e));
    return { ...d, entries: mergeReorderedItems(d.entries, orderedEntries, (e) => e.sourceId) };
  });
}

export function replaceDraftEntries(
  prev: PendingSubmissionDraft[],
  localId: string,
  nextFiles: File[],
): PendingSubmissionDraft[] {
  return prev.map((d) => {
    if (d.localId !== localId || d.frozen || nextFiles.length !== d.entries.length) return d;
    return {
      ...d,
      entries: d.entries.map((e, idx) => ({ ...e, file: nextFiles[idx] ?? e.file })),
      blockedReason: getGroupBlockedReason(nextFiles),
    };
  });
}

export function detachDraftEntry(
  prev: PendingSubmissionDraft[],
  localId: string,
  index: number,
  hasClass: boolean,
  buildDraftsFromEntries: (entries: DraftFileEntry[], mode: 'per_file') => PendingSubmissionDraft[],
): PendingSubmissionDraft[] {
  const target = prev.find((d) => d.localId === localId);
  if (!target || target.entries.length <= 1 || target.frozen) return prev;
  const detached = target.entries[index];
  if (!detached) return prev;
  const remaining = target.entries.filter((_, i) => i !== index);
  const detachedDraft = buildDraftsFromEntries([detached], 'per_file')[0];
  return prev.flatMap((d) =>
    d.localId === localId
      ? [
          {
            ...d,
            entries: remaining,
            blockedReason: getGroupBlockedReason(remaining.map((entry) => entry.file)),
            matchNote:
              !hasClass && remaining.length > 1
                ? `整卷合并（共 ${remaining.length} 个文件一次交由 AI）`
                : d.matchNote,
          },
          detachedDraft,
        ]
      : [d],
  );
}

export function mergeTwoDrafts(
  prev: PendingSubmissionDraft[],
  fromLocalId: string,
  targetLocalId: string,
  hasClass: boolean,
): PendingSubmissionDraft[] {
  if (fromLocalId === targetLocalId) return prev;
  const src = prev.find((d) => d.localId === fromLocalId);
  const dst = prev.find((d) => d.localId === targetLocalId);
  if (!src || !dst || src.frozen || dst.frozen) return prev;
  const mergedEntries = [...dst.entries, ...src.entries];
  const sameStudent = Boolean(src.studentId && dst.studentId && src.studentId === dst.studentId);
  const needsDecision = Boolean(hasClass && !sameStudent && (!dst.studentId || Boolean(src.studentId)));
  return prev
    .filter((d) => d.localId !== fromLocalId)
    .map((d) =>
      d.localId === targetLocalId
        ? {
            ...d,
            entries: mergedEntries,
            blockedReason: getGroupBlockedReason(mergedEntries.map((entry) => entry.file)),
            studentId: sameStudent ? dst.studentId : hasClass ? (src.studentId ? '' : dst.studentId) : '',
            createMissingStudent: sameStudent ? false : d.createMissingStudent,
            needsDecision,
            matchNote: !hasClass
              ? `整卷合并（共 ${mergedEntries.length} 个文件一次交由 AI）`
              : sameStudent
                ? `已合并同一学生的 ${mergedEntries.length} 个文件`
                : '合并后请确认学生归属、新建学生或勾选不绑定',
          }
        : d,
    );
}

export function mergeAllDrafts(
  pendingDrafts: PendingSubmissionDraft[],
  hasClass: boolean,
): { drafts?: PendingSubmissionDraft[]; error?: string } {
  const allEntries = pendingDrafts.flatMap((d) => d.entries);
  const allFiles = allEntries.map((e) => e.file);
  const error = getGroupBlockedReason(allFiles);
  if (error) return { error };
  const first = pendingDrafts[0];
  const distinctIds = new Set(pendingDrafts.map((d) => d.studentId).filter(Boolean));
  const allMatchedSameStudent =
    hasClass && distinctIds.size === 1 && pendingDrafts.every((d) => d.studentId && !d.needsDecision);
  if (!hasClass) {
    return {
      drafts: [
        {
          localId: first.localId,
          entries: allEntries,
          label: defaultMergedLabel(allFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: `整卷合并（共 ${allFiles.length} 个文件一次交由 AI）`,
          needsDecision: false,
        },
      ],
    };
  }
  if (allMatchedSameStudent) {
    return {
      drafts: [
        {
          localId: first.localId,
          entries: allEntries,
          label: first.label,
          studentId: [...distinctIds][0],
          confirmedUnbound: false,
          matchNote: `已合并同一学生的 ${allFiles.length} 个文件`,
          needsDecision: false,
        },
      ],
    };
  }
  return {
    drafts: [
      {
        localId: first.localId,
        entries: allEntries,
        label: defaultMergedLabel(allFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '合并前包含不同或未决学生，请重新指定归属学生或勾选不绑定',
        needsDecision: true,
      },
    ],
  };
}
