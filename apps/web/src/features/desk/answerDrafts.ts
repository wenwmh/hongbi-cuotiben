import { resolveAllowedMime } from '@/lib/files';
import { defaultMergedLabel, matchRosterStudent } from '@/lib/classAnswerImport';
import { type DraftFileEntry, type PendingSubmissionDraft } from '../batches/ClassAnswerImportConfirmModal';
import type { UploadContext, UploadSession } from './useUploadSession';

type GroupStudentMatch<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T }
  | { kind: 'conflict'; names: string[] }
  | { kind: 'partial_unmatched'; matchedName: string }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

/** 逐一校验整组所有文件：仅当组内全部文件均唯一匹配到同一位学生时才允许自动绑定 */
function resolveGroupStudentMatch<T extends { id: string; username: string }>(
  files: File[],
  students: T[],
): GroupStudentMatch<T> {
  if (!files.length) return { kind: 'none' };
  const matches = files.map((file) => matchRosterStudent(file.name, students));
  const uniqueMap = new Map<string, T>();
  let anyNone = false;
  let firstAmbiguous: T[] | null = null;
  for (const m of matches) {
    if (m.kind === 'unique') uniqueMap.set(m.student.id, m.student);
    else if (m.kind === 'confirm') firstAmbiguous ??= m.candidates;
    else anyNone = true;
  }
  if (uniqueMap.size > 1) {
    return { kind: 'conflict', names: [...uniqueMap.values()].map((s) => s.username) };
  }
  if (firstAmbiguous) {
    return { kind: 'ambiguous', candidates: firstAmbiguous };
  }
  if (uniqueMap.size === 1) {
    const student = [...uniqueMap.values()][0];
    if (anyNone) return { kind: 'partial_unmatched', matchedName: student.username };
    return { kind: 'unique', student };
  }
  return { kind: 'none' };
}

let draftSeq = 1;

export function nextDraftId() {
  return draftSeq++;
}

export function createDraftBuilder({ batch }: UploadContext, session: UploadSession) {
  const { rosterQuery, onlineSubmittedStudentIds, existingStudentIds } = session;
  // 构建草稿列表：每个文件携带稳定的 sourceId，班级模式严格校验组内全部文件指向同一学生
  const buildDraftsFromEntries = (
    entries: DraftFileEntry[],
    mode: 'auto' | 'single' | 'per_file',
  ): PendingSubmissionDraft[] => {
    const students = rosterQuery.data ?? [];
    const rosterReady = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    const pdfCount = entries.filter((e) => resolveAllowedMime(e.file) === 'application/pdf').length;
    const allImages = pdfCount === 0;

    let groups: DraftFileEntry[][] = [];

    if (mode === 'single') {
      groups = [entries];
    } else if (mode === 'per_file') {
      groups = entries.map((e) => [e]);
    } else if (!batch?.classId) {
      // 自由批改：一次上传多张纯图片（或单文件）默认合并为 1 份多页整卷，直接全部交给 AI 整卷批改；
      // 只有一次选择多份 PDF 时才默认拆为多份独立答卷
      groups = allImages || entries.length === 1 ? [entries] : entries.map((e) => [e]);
    } else if (rosterReady) {
      // 班级模式：同名学生多张照片自动合并为同一份多页答卷；若全为图片且无任何匹配，也默认合并为 1 份整卷减少重复选择
      const byStudent = new Map<string, DraftFileEntry[]>();
      const unmatched: DraftFileEntry[] = [];
      for (const entry of entries) {
        const m = matchRosterStudent(entry.file.name, students);
        if (m.kind === 'unique') {
          const list = byStudent.get(m.student.id) ?? [];
          list.push(entry);
          byStudent.set(m.student.id, list);
        } else {
          unmatched.push(entry);
        }
      }
      if (byStudent.size === 0 && allImages && unmatched.length > 1) {
        groups = [unmatched];
      } else {
        for (const list of byStudent.values()) groups.push(list);
        for (const entry of unmatched) groups.push([entry]);
      }
    } else {
      groups = allImages && entries.length > 1 ? [entries] : entries.map((e) => [e]);
    }

    return groups.map((group) => {
      const groupFiles = group.map((e) => e.file);
      const id = `d_${nextDraftId()}`;

      if (!batch?.classId) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: group.length > 1 ? `整卷合并（共 ${group.length} 个文件一次交由 AI）` : '整卷直批（上传即开始）',
          needsDecision: false,
        };
      }
      if (!rosterReady) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: '班级名册尚未加载完成，请手动指定学生或勾选不绑定',
          needsDecision: true,
        };
      }

      const match = resolveGroupStudentMatch(groupFiles, students);
      if (match.kind === 'unique') {
        const alreadyExists = existingStudentIds.has(match.student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(match.student.id);
        return {
          localId: id,
          entries: group,
          label: match.student.displayName || match.student.username,
          studentId: alreadyExists ? '' : match.student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${match.student.username}）已交在线作业，请直接在名册送批或改选其他学生`
              : `该学生（${match.student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : group.length > 1
              ? `已自动归并同一学生的 ${group.length} 个文件：${match.student.username}`
              : `已精确匹配：${match.student.username}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
        };
      }
      if (match.kind === 'conflict') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `包含不同学生的文件（${match.names.join('、')}），请拆分为多份答卷或手动确认归属`,
          needsDecision: true,
          matchKind: 'confirm',
        };
      }
      if (match.kind === 'partial_unmatched') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `仅部分文件匹配到 ${match.matchedName}，其余页未识别归属，请手动确认`,
          needsDecision: true,
          matchKind: 'none',
        };
      }
      if (match.kind === 'ambiguous') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `匹配到多名候选学生（${match.candidates.map((c) => c.username).join('、')}），请手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
        };
      }
      return {
        localId: id,
        entries: group,
        label: defaultMergedLabel(groupFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
      };
    });
  };
  return buildDraftsFromEntries;
}
