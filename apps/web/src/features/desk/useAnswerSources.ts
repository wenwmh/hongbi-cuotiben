import { useEffect, useRef } from 'react';
import {
  extractClipboardImageFiles,
  resolveAllowedMime,
  validateFileGroup,
  validateUploadFile,
} from '@/lib/files';
import {
  analyzeClassAnswerImport,
  defaultMergedLabel,
  readClassAnswerDataTransfer,
  readClassAnswerSources,
  type ClassAnswerSourceRead,
} from '@/lib/classAnswerImport';
import { hasBlockingShortcutOverlay, isTextEntryShortcutTarget } from '@/lib/shortcuts';
import { useToast } from '@/app/providers';
import { type DraftFileEntry, type PendingSubmissionDraft } from '../batches/ClassAnswerImportConfirmModal';
import type { UploadContext, UploadSession } from './useUploadSession';
import { createDraftBuilder, nextDraftId } from './answerDrafts';

export function useAnswerSources(context: UploadContext, session: UploadSession) {
  const { batch, assignmentReady, overlayOpen, uploadDropzoneRef } = context;
  const { push } = useToast();
  const buildDraftsFromEntries = createDraftBuilder(context, session);
  const {
    uploadingRef, setPendingDrafts, confirmOpen, setConfirmOpen, setImportSummary, uploading, rosterQuery,
    onlineSubmittedStudentIds, existingStudentIds,
  } = session;

  // 准备批量上传清单（保留严格边界匹配 + 未决行必须确认）
  const prepareFiles = (rawFiles: FileList | File[], mode: 'auto' | 'single' | 'per_file' = 'auto'): number => {
    if (uploading || uploadingRef.current) {
      push('正在上传上一批文件，请稍候', 'info');
      return 0;
    }
    const files = Array.from(rawFiles);
    if (!files.length) return 0;

    const validEntries: DraftFileEntry[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      if (!resolveAllowedMime(f)) {
        const check = validateUploadFile(f);
        rejected.push(
          check.ok ? `不支持的文件格式「${f.name || '未命名文件'}」` : check.error,
        );
        continue;
      }
      validEntries.push({ sourceId: `f_${nextDraftId()}`, file: f });
    }
    if (rejected.length) {
      push(`已忽略 ${rejected.length} 个不支持的文件：${rejected[0]}`, 'error');
    }
    if (!validEntries.length) return 0;

    const drafts = buildDraftsFromEntries(validEntries, mode);
    let groupError: string | undefined;
    const checkedDrafts: PendingSubmissionDraft[] = drafts.map((draft) => {
      const result = validateFileGroup(draft.entries.map((e) => e.file));
      if (result.ok) return draft;
      groupError ??= result.error;
      return { ...draft, blockedReason: result.error };
    });
    if (groupError) push(groupError, 'error');
    if (!checkedDrafts.length) return 0;

    setImportSummary(null);
    setPendingDrafts(checkedDrafts);
    setConfirmOpen(true);
    return checkedDrafts.reduce((sum, d) => sum + d.entries.length, 0);
  };

  const acceptImportedSources = (read: ClassAnswerSourceRead): number => {
    if (read.errors.length) push(read.errors[0], 'error');
    if (read.warnings.length) push(read.warnings[0], 'info');
    const rosterLoaded = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    if (!rosterLoaded) {
      push('班级名册尚未加载完成，请稍后重试 ZIP / 文件夹导入', 'info');
      return 0;
    }
    const students = rosterQuery.data ?? [];
    const analysis = analyzeClassAnswerImport(read.files, students, {
      skippedFiles: read.skippedFiles,
    });
    setImportSummary(analysis.summary);
    if (!analysis.groups.length) {
      if (!read.errors.length) {
        push(
          read.skippedFiles > 0
            ? `未发现可导入答卷，已跳过 ${read.skippedFiles} 个文件`
            : '未发现可导入的 JPG、PNG 或 PDF 答卷',
          'error',
        );
      }
      return 0;
    }

    const drafts: PendingSubmissionDraft[] = analysis.groups.map((group) => {
      const groupFiles = group.files.map((entry) => entry.file);
      const entries: DraftFileEntry[] = group.files.map((entry) => ({
        sourceId: `f_${nextDraftId()}`,
        file: entry.file,
      }));
      const localId = `d_${nextDraftId()}`;
      const blockedReason = group.blockedReasons.join('；') || undefined;
      if (!batch?.classId) {
        return {
          localId,
          entries,
          label: group.sourceKind === 'directory' ? group.sourceName : defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: groupFiles.length > 1
            ? `已按目录聚合为 ${groupFiles.length} 页整卷`
            : '整卷直批（上传即开始）',
          needsDecision: false,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'unique') {
        const student = group.match.student;
        const alreadyExists = existingStudentIds.has(student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(student.id);
        return {
          localId,
          entries,
          label: student.displayName || group.sourceName || student.username,
          studentId: alreadyExists ? '' : student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${student.username}）已交在线作业，请改选其他学生或勾选不绑定`
              : `该学生（${student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : `${group.match.basis === 'exact' ? '已精确匹配' : '去空白/前缀清洗后匹配'}：${student.username}${groupFiles.length > 1 ? `（${groupFiles.length} 页已聚合）` : ''}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'confirm') {
        const names = group.match.candidates.map((candidate) => candidate.username);
        return {
          localId,
          entries,
          label: group.sourceName,
          studentId: '',
          confirmedUnbound: false,
          matchNote: `${
            group.match.reason === 'fuzzy'
              ? `同音近形候选：${names.join('、')}`
              : `存在歧义候选：${names.join('、')}`
          }，请老师手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
          blockedReason,
        };
      }
      return {
        localId,
        entries,
        label: group.sourceName,
        studentId: '',
        confirmedUnbound: false,
        matchNote: group.sourceKind === 'directory'
          ? `目录「${group.sourceName}」未匹配到班级学生，请手动选择或确认不绑定`
          : '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
        blockedReason,
      };
    });
    setPendingDrafts(drafts);
    setConfirmOpen(true);
    return drafts.reduce((sum, draft) => sum + draft.entries.length, 0);
  };

  const prepareZipFile = async (file: File) => {
    const read = await readClassAnswerSources([file]);
    acceptImportedSources(read);
  };

  const prepareDroppedSources = async (transfer: DataTransfer) => {
    const entries = Array.from(transfer.items ?? []).map((item) =>
      (item as DataTransferItem & {
        webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
      }).webkitGetAsEntry?.(),
    );
    const hasDirectoryOrZip =
      entries.some((entry) => Boolean(entry?.isDirectory)) ||
      Array.from(transfer.files).some((file) => file.name.toLowerCase().endsWith('.zip'));
    if (!hasDirectoryOrZip) {
      prepareFiles(transfer.files, 'auto');
      return;
    }
    const read = await readClassAnswerDataTransfer(transfer);
    acceptImportedSources(read);
  };

  // 用 ref 始终持有最新 batch/roster/草稿状态，杜绝冷启动首屏闭包陈旧导致班级批改被误判为自由批改
  const pasteHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  pasteHandlerRef.current = (e: ClipboardEvent) => {
    if (e.defaultPrevented || !assignmentReady) return;
    // 任意弹窗/抽屉/菜单打开或处于上传提交流程中时，直接忽略全局粘贴，防止误触或篡改上传核对清单
    if (
      uploading ||
      uploadingRef.current ||
      confirmOpen ||
      overlayOpen ||
      hasBlockingShortcutOverlay()
    ) {
      return;
    }

    const inUploadDropzone =
      e.target instanceof Node && Boolean(uploadDropzoneRef.current?.contains(e.target));
    if (
      !inUploadDropzone &&
      (isTextEntryShortcutTarget(e.target) || isTextEntryShortcutTarget(document.activeElement))
    ) {
      return;
    }

    const imgs = extractClipboardImageFiles(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    if (!batch || (batch.classId && rosterQuery.isLoading)) {
      push('正在加载批次与班级名册，请稍后再粘贴', 'info');
      return;
    }
    const accepted = prepareFiles(imgs, 'auto');
    if (accepted > 0) {
      push(`已从剪贴板读取 ${accepted} 页截图`, 'success');
    }
  };

  useEffect(() => {
    const listener = (e: ClipboardEvent) => pasteHandlerRef.current(e);
    window.addEventListener('paste', listener);
    return () => window.removeEventListener('paste', listener);
  }, []);

  return { buildDraftsFromEntries, prepareFiles, acceptImportedSources, prepareZipFile, prepareDroppedSources };
}
