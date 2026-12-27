import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { AlertCircle, CheckCircle2, Merge, X } from 'lucide-react';
import { useToast } from '@/app/providers';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Checkbox } from '@/components/ui/controls';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { IconButton } from '@/components/ui/icon-button';
import { Button, DialogActionBar, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { importSourcePath, defaultMergedLabel, type ClassAnswerImportSummary } from '@/lib/classAnswerImport';
import { isScannableRasterImage, mergeReorderedItems, validateFileGroup } from '@/lib/files';

export interface DraftFileEntry {
  sourceId: string;
  file: File;
}

export interface PendingSubmissionDraft {
  localId: string;
  /** 每个文件携带独立稳定的 sourceId，随调序、合并、拆分、删页一起流转，确保失败重试精确剔除 */
  entries: DraftFileEntry[];
  label: string;
  studentId: string;
  /** 班级模式下：未匹配/多候选行必须由老师显式选择学生或明确勾选“不绑定学生” */
  confirmedUnbound: boolean;
  matchNote: string;
  needsDecision: boolean;
  matchKind?: 'unique' | 'confirm' | 'none';
  blockedReason?: string;
  frozen?: boolean;
}

interface ClassAnswerImportConfirmModalProps {
  open: boolean;
  locked: boolean;
  canSubmit: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  pendingDrafts: PendingSubmissionDraft[];
  setPendingDrafts: Dispatch<SetStateAction<PendingSubmissionDraft[]>>;
  importSummary: ClassAnswerImportSummary | null;
  hasClass: boolean;
  students: readonly { id: string; username: string; displayName?: string }[];
  onlineSubmittedStudentIds: ReadonlySet<string>;
  duplicatePendingStudentIds: ReadonlySet<string>;
  isExistingStudentConflict: (studentId: string, localId: string) => boolean;
  buildDraftsFromEntries: (entries: DraftFileEntry[], mode: 'per_file') => PendingSubmissionDraft[];
}

function getGroupBlockedReason(files: File[]): string | undefined {
  const validation = validateFileGroup(files);
  return validation.ok ? undefined : validation.error;
}

export function ClassAnswerImportConfirmModal({
  open,
  locked,
  canSubmit,
  onCancel,
  onSubmit,
  pendingDrafts,
  setPendingDrafts,
  importSummary,
  hasClass,
  students,
  onlineSubmittedStudentIds,
  duplicatePendingStudentIds,
  isExistingStudentConflict,
  buildDraftsFromEntries,
}: ClassAnswerImportConfirmModalProps) {
  const { push } = useToast();
  const columns = hasClass
    ? 'md:grid-cols-[minmax(0,1.35fr)_minmax(110px,1fr)_minmax(135px,1fr)_minmax(180px,1.6fr)_6rem]'
    : 'md:grid-cols-[minmax(0,1.5fr)_minmax(140px,1fr)_minmax(210px,1.6fr)_6rem]';

  const pageCount = pendingDrafts.reduce((total, draft) => total + draft.entries.length, 0);
  const hasFrozenDraft = pendingDrafts.some((draft) => draft.frozen);

  const moveDraftFile = (localId: string, index: number, delta: -1 | 1) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        const target = index + delta;
        if (target < 0 || target >= d.entries.length) return d;
        const nextEntries = [...d.entries];
        [nextEntries[index], nextEntries[target]] = [nextEntries[target], nextEntries[index]];
        return { ...d, entries: nextEntries };
      }),
    );
  };

  const removeDraftFile = (localId: string, index: number) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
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
      }),
    );
  };

  const reorderDraftFilesByRef = (localId: string, orderedFiles: File[]) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        const entryByFile = new Map(d.entries.map((e) => [e.file, e]));
        const orderedEntries = orderedFiles
          .map((f) => entryByFile.get(f))
          .filter((e): e is DraftFileEntry => Boolean(e));
        return {
          ...d,
          entries: mergeReorderedItems(d.entries, orderedEntries, (e) => e.sourceId),
        };
      }),
    );
  };

  const replaceDraftFiles = (localId: string, nextFiles: File[]) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        if (nextFiles.length !== d.entries.length) return d;
        return {
          ...d,
          entries: d.entries.map((e, idx) => ({ ...e, file: nextFiles[idx] ?? e.file })),
          blockedReason: getGroupBlockedReason(nextFiles),
        };
      }),
    );
  };

  const detachDraftFile = (localId: string, index: number) => {
    setPendingDrafts((prev) => {
      const target = prev.find((d) => d.localId === localId);
      if (!target || target.entries.length <= 1 || target.frozen) return prev;
      const detached = target.entries[index];
      if (!detached) return prev;
      const remaining = target.entries.filter((_, i) => i !== index);
      const remainingBlockedReason = getGroupBlockedReason(remaining.map((entry) => entry.file));
      const detachedDraft = buildDraftsFromEntries([detached], 'per_file')[0];
      return prev.flatMap((d) =>
        d.localId === localId
          ? [
              {
                ...d,
                entries: remaining,
                blockedReason: remainingBlockedReason,
                matchNote:
                  !hasClass && remaining.length > 1
                    ? `整卷合并（共 ${remaining.length} 个文件一次交由 AI）`
                    : d.matchNote,
              },
              detachedDraft,
            ]
          : [d],
      );
    });
    push('已将该页拆出为独立答卷', 'info');
  };

  const mergeDraftInto = (fromLocalId: string, targetLocalId: string) => {
    if (fromLocalId === targetLocalId) return;
    setPendingDrafts((prev) => {
      const src = prev.find((d) => d.localId === fromLocalId);
      const dst = prev.find((d) => d.localId === targetLocalId);
      if (!src || !dst || src.frozen || dst.frozen) return prev;
      const mergedEntries = [...dst.entries, ...src.entries];
      const mergedBlockedReason = getGroupBlockedReason(mergedEntries.map((entry) => entry.file));
      const sameStudent = Boolean(src.studentId && dst.studentId && src.studentId === dst.studentId);
      const needsDecision = Boolean(hasClass && !sameStudent && (!dst.studentId || Boolean(src.studentId)));
      return prev
        .filter((d) => d.localId !== fromLocalId)
        .map((d) =>
          d.localId === targetLocalId
            ? {
                ...d,
                entries: mergedEntries,
                blockedReason: mergedBlockedReason,
                studentId: sameStudent ? dst.studentId : hasClass ? (src.studentId ? '' : dst.studentId) : '',
                needsDecision,
                matchNote: !hasClass
                  ? `整卷合并（共 ${mergedEntries.length} 个文件一次交由 AI）`
                  : sameStudent
                    ? `已合并同一学生的 ${mergedEntries.length} 个文件`
                    : '合并后请确认学生归属或勾选不绑定',
              }
            : d,
        );
    });
  };

  // 将当前单份多页整卷一键拆为每文件 1 份独立答卷（保留每个文件自己的稳定 sourceId）
  const splitAllPendingPerFile = () => {
    if (hasFrozenDraft) return;
    const allEntries = pendingDrafts.flatMap((d) => d.entries);
    if (allEntries.length <= 1) return;
    setPendingDrafts(buildDraftsFromEntries(allEntries, 'per_file'));
  };

  // 将当前清单中所有行合并为同一份多页答卷：仅当所有行都明确指向同一学生才保留绑定
  const mergeAllPendingIntoOne = () => {
    if (pendingDrafts.length <= 1 || hasFrozenDraft) return;
    const allEntries = pendingDrafts.flatMap((d) => d.entries);
    const allFiles = allEntries.map((e) => e.file);
    const error = getGroupBlockedReason(allFiles);
    if (error) {
      push(error, 'error');
      return;
    }
    const first = pendingDrafts[0];
    const distinctIds = new Set(pendingDrafts.map((d) => d.studentId).filter(Boolean));
    const allMatchedSameStudent =
      hasClass &&
      distinctIds.size === 1 &&
      pendingDrafts.every((d) => d.studentId && !d.needsDecision);

    if (!hasClass) {
      setPendingDrafts([
        {
          localId: first.localId,
          entries: allEntries,
          label: defaultMergedLabel(allFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: `整卷合并（共 ${allFiles.length} 个文件一次交由 AI）`,
          needsDecision: false,
        },
      ]);
      return;
    }

    if (allMatchedSameStudent) {
      const sid = [...distinctIds][0];
      setPendingDrafts([
        {
          localId: first.localId,
          entries: allEntries,
          label: first.label,
          studentId: sid,
          confirmedUnbound: false,
          matchNote: `已合并同一学生的 ${allFiles.length} 个文件`,
          needsDecision: false,
        },
      ]);
      return;
    }

    setPendingDrafts([
      {
        localId: first.localId,
        entries: allEntries,
        label: defaultMergedLabel(allFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '合并前包含不同或未决学生，请重新指定归属学生或勾选不绑定',
        needsDecision: true,
      },
    ]);
  };

  const singleMergedFiles = useMemo(
    () => (pendingDrafts.length === 1 ? pendingDrafts[0].entries.map((e) => e.file) : []),
    [pendingDrafts],
  );

  const importOverview = useMemo(() => {
    if (!importSummary) return null;
    const blockedFileCount = pendingDrafts.reduce(
      (total, draft) => total + (draft.blockedReason ? draft.entries.length : 0),
      0,
    );
    const matchedCount = new Set(
      pendingDrafts.map((draft) => draft.studentId).filter(Boolean),
    ).size;
    const needsConfirmationCount = pendingDrafts.filter(
      (draft) => !draft.studentId && !draft.confirmedUnbound,
    ).length;
    return {
      ...importSummary,
      groupCount: pendingDrafts.length,
      matchedCount,
      needsConfirmationCount,
      blockedFileCount,
    };
  }, [importSummary, pendingDrafts]);

  return (
    <ModalDialog
      open={open}
      preventClose={locked}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !locked) onCancel();
      }}
      title={`确认上传并自动批改（${pendingDrafts.length} 份答卷）`}
      description={
        hasClass
          ? '按学生目录聚合的多页答卷默认整组提交；同音近形或歧义只标候选，必须由老师手动确认，超限组会阻断提交且绝不截断。'
          : '确认答卷名称后将直接上传并自动启动整卷批改。'
      }
      widthClass="max-w-5xl"
      footer={
        <DialogActionBar>
          <Button
            variant="secondary"
            disabled={locked}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            variant="brand"
            loading={locked}
            disabled={!canSubmit || !pendingDrafts.length}
            onClick={onSubmit}
          >
            确认上传并自动批改（{pendingDrafts.length} 份）
          </Button>
        </DialogActionBar>
      }
    >
      <div className="space-y-3">
        {importOverview && (
          <section
            data-slot="class-answer-import-summary"
            aria-label="班级答卷导入摘要"
            className="grid grid-cols-2 gap-x-5 gap-y-2.5 border-y border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-1 py-3 sm:grid-cols-5"
          >
            {[
              ['总输入页数', importOverview.inputFiles],
              ['已聚合份数', importOverview.groupCount],
              ['已匹配人数', importOverview.matchedCount],
              ['待确认归属', importOverview.needsConfirmationCount],
              ['超限 / 跳过文件', importOverview.blockedFileCount + importOverview.skippedFileCount],
            ].map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-[11px] text-[var(--ink-muted)]">{label}</dt>
                <dd className="mt-0.5 font-mono-data text-lg font-semibold tabular-nums text-[var(--ink-primary)]">
                  {value}
                </dd>
              </div>
            ))}
          </section>
        )}

        {pageCount > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-1 py-1.5 text-xs">
            <span className="text-[var(--ink-secondary)]">
              {pendingDrafts.length === 1
                ? `已合并为 1 份多页整卷（共 ${pendingDrafts[0].entries.length} 个文件），将一次性交给 AI 整卷批改：`
                : `当前拆分为 ${pendingDrafts.length} 份独立答卷（共 ${pageCount} 个文件）：`}
            </span>
            <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5">
              <button
                type="button"
                disabled={hasFrozenDraft}
                onClick={mergeAllPendingIntoOne}
                className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                  pendingDrafts.length === 1
                    ? 'bg-[var(--brand)] text-white'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                合并为 1 份整卷
              </button>
              <button
                type="button"
                disabled={hasFrozenDraft}
                onClick={splitAllPendingPerFile}
                className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                  pendingDrafts.length > 1
                    ? 'bg-[var(--brand)] text-white'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                逐文件拆分
              </button>
            </div>
          </div>
        )}

        {duplicatePendingStudentIds.size > 0 && (
          <div className="rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]">
            存在多个行绑定了同一位学生，请改选或将其合并为同一份多页答卷。
          </div>
        )}

        {pendingDrafts.length === 1 &&
          (singleMergedFiles.length > 1 ||
            (singleMergedFiles.length === 1 && isScannableRasterImage(singleMergedFiles[0]))) && (
          <div className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3">
            <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
              <span>
                {singleMergedFiles.length > 1
                  ? '页面预览与顺序（可点击左右箭头调整页序，或一键扫描去阴影白底）'
                  : '拍照答卷预览（支持一键去阴影白底或四角切边拉平）'}
              </span>
              <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                共 {singleMergedFiles.length} 个文件（PDF 页数批改后显示）
              </span>
            </div>
            <FileThumbStrip
              files={singleMergedFiles}
              disabled={Boolean(pendingDrafts[0].frozen)}
              onMove={(idx, delta) => moveDraftFile(pendingDrafts[0].localId, idx, delta)}
              onReorderFiles={(ordered) => reorderDraftFilesByRef(pendingDrafts[0].localId, ordered)}
              onReplaceFiles={(nextFiles) => replaceDraftFiles(pendingDrafts[0].localId, nextFiles)}
              onRemove={(idx) => removeDraftFile(pendingDrafts[0].localId, idx)}
              onDetachPage={(idx) => detachDraftFile(pendingDrafts[0].localId, idx)}
            />
          </div>
        )}

        <div className="rounded-lg border border-[var(--border-default)]">
          <div
            className={`hidden border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px] text-[var(--ink-secondary)] md:grid md:gap-3 ${columns}`}
          >
            <span>文件</span>
            <span>答卷显示名</span>
            {hasClass && <span>绑定学生</span>}
            <span>状态 / 确认</span>
            <span />
          </div>
          <div className="divide-y divide-[var(--border-default)]">
            {pendingDrafts.map((row) => {
              const isDup = Boolean(
                row.studentId &&
                  (duplicatePendingStudentIds.has(row.studentId) ||
                    isExistingStudentConflict(row.studentId, row.localId)),
              );
              return (
                <div
                  key={row.localId}
                  className={`grid grid-cols-1 gap-3 px-3 py-3 text-xs md:items-start ${columns} ${row.matchKind === 'confirm' ? 'bg-[var(--verdict-review-tint)]/45' : ''}`}
                >
                  <div
                    className="min-w-0 font-mono-data text-[11px]"
                    title={row.entries.map((e) => importSourcePath(e.file)).join(', ')}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 flex-1 break-all">
                        {importSourcePath(row.entries[0].file)}
                      </span>
                      {row.entries.length > 1 && (
                        <span className="shrink-0 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-data text-[10px] text-[var(--ink-secondary)]">
                          {row.entries.length} 页
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <span className="mb-1 block text-[10px] text-[var(--ink-muted)] md:hidden">答卷显示名</span>
                    <Input
                      value={row.label}
                      disabled={row.frozen}
                      onChange={(e) =>
                        setPendingDrafts((prev) =>
                          prev.map((d) => (d.localId === row.localId ? { ...d, label: e.target.value } : d)),
                        )
                      }
                      className="h-7 w-full max-sm:h-9 sm:text-xs max-sm:text-[16px]"
                    />
                  </div>
                  {hasClass && (
                    <div className="min-w-0">
                      <span className="mb-1 block text-[10px] text-[var(--ink-muted)] md:hidden">绑定学生</span>
                      <Select
                        aria-label={`答卷 ${row.label} 绑定学生`}
                        value={row.studentId}
                        disabled={row.frozen}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          const stu = students.find((s) => s.id === nextId);
                          setPendingDrafts((prev) =>
                            prev.map((d) =>
                              d.localId === row.localId
                                ? {
                                    ...d,
                                    studentId: nextId,
                                    label: stu ? stu.displayName || stu.username : d.label,
                                    confirmedUnbound: false,
                                    needsDecision: !nextId,
                                    matchNote: stu ? `已指定：${stu.displayName || stu.username}` : '请选择学生或勾选不绑定',
                                    matchKind: stu ? 'unique' : 'none',
                                  }
                                : d,
                            ),
                          );
                        }}
                        className={`h-7 w-full text-xs max-sm:h-9 max-sm:text-[16px] ${
                          isDup
                            ? 'border-[var(--verdict-wrong)]'
                            : row.matchKind === 'confirm'
                              ? 'border-[var(--verdict-review)] bg-[var(--verdict-review-tint)]/40'
                              : ''
                        }`}
                      >
                        <option value="">— 选择班级学生 —</option>
                        {students.map((s) => {
                          const conflict = isExistingStudentConflict(s.id, row.localId);
                          const onlineConflict = conflict && onlineSubmittedStudentIds.has(s.id);
                          return (
                            <option key={s.id} value={s.id} disabled={conflict}>
                              {s.displayName && s.displayName !== s.username ? `${s.displayName}（${s.username}）` : s.username}
                              {conflict ? (onlineConflict ? '（已交在线作业）' : '（已有答卷）') : ''}
                            </option>
                          );
                        })}
                      </Select>
                    </div>
                  )}
                  <div className="min-w-0 text-[11px] [overflow-wrap:anywhere]">
                    <span className="mb-1 block text-[10px] text-[var(--ink-muted)] md:hidden">状态 / 确认</span>
                    {row.blockedReason ? (
                      <div className="mb-1.5 border-l-2 border-[var(--verdict-wrong)] bg-[var(--verdict-wrong-tint)]/60 px-2 py-1 leading-relaxed text-[var(--verdict-wrong)]">
                        <AlertCircle className="mr-1 inline h-3 w-3" />
                        {row.blockedReason}
                      </div>
                    ) : null}
                    {isDup ? (
                      <span className="text-[var(--verdict-wrong)]">
                        {onlineSubmittedStudentIds.has(row.studentId)
                          ? '该学生已交在线作业'
                          : '该学生重复或已有答卷'}
                      </span>
                    ) : row.frozen ? (
                      <span className="text-[var(--brand)]">{row.matchNote}</span>
                    ) : hasClass && !row.studentId ? (
                      <div className="space-y-1.5">
                        {row.matchKind === 'confirm' && (
                          <p className="font-semibold text-[var(--verdict-review)]">
                            歧义高亮 · 待老师手动确认
                          </p>
                        )}
                        <p className="text-[var(--verdict-review)]">{row.matchNote}</p>
                        <label className="inline-flex items-center gap-2 text-[var(--ink-primary)] cursor-pointer select-none">
                          <Checkbox
                            checked={row.confirmedUnbound}
                            onCheckedChange={(v) =>
                              setPendingDrafts((prev) =>
                                prev.map((d) =>
                                  d.localId === row.localId
                                    ? { ...d, confirmedUnbound: Boolean(v) }
                                    : d,
                                ),
                              )
                            }
                          />
                          <span>确认不绑定学生账号</span>
                        </label>
                      </div>
                    ) : (
                      <span className="text-[var(--verdict-correct)]">
                        <CheckCircle2 className="mr-1 inline h-3 w-3" />
                        {row.matchNote}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-end gap-1">
                    {!row.frozen && pendingDrafts.length > 1 && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="并入其他答卷"
                            className="h-7 whitespace-nowrap px-2 text-[11px]"
                          >
                            <Merge className="h-3.5 w-3.5" />
                            并入
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-[220px]">
                          <DropdownMenuLabel>将此行页面并入哪份答卷？</DropdownMenuLabel>
                          <DropdownMenuSeparator />
                          {pendingDrafts
                            .filter((other) => other.localId !== row.localId)
                            .map((other) => (
                              <DropdownMenuItem
                                key={other.localId}
                                disabled={Boolean(other.blockedReason || other.frozen)}
                                onSelect={() => mergeDraftInto(row.localId, other.localId)}
                              >
                                <span className="min-w-0 flex-1 truncate">{other.label}</span>
                                <span className="shrink-0 font-mono-data text-[10px] text-[var(--ink-muted)]">
                                  {other.entries.length} 个文件
                                </span>
                              </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                    {!row.frozen && <IconButton
                      aria-label="移除"
                      tooltip="移除该待上传行"
                      tone="danger"
                      onClick={() =>
                        setPendingDrafts((prev) => prev.filter((d) => d.localId !== row.localId))
                      }
                    >
                      <X className="h-3.5 w-3.5" />
                    </IconButton>}
                    {row.frozen && (
                      <span className="whitespace-nowrap text-[11px] text-[var(--ink-muted)]">
                        已锁定重试
                      </span>
                    )}
                  </div>
                  {row.entries.length > 1 && (
                    <details className="col-span-full min-w-0 text-xs">
                      <summary className="cursor-pointer text-[var(--ink-secondary)]">展开页序 / 删页</summary>
                      <ol className="mt-1.5 divide-y divide-[var(--border-default)] rounded bg-[var(--bg-subtle)] px-2">
                        {row.entries.map((entry, pageIndex) => (
                          <li key={entry.sourceId} className="flex min-w-0 items-center gap-2 py-1">
                            <span className="w-4 shrink-0 text-right font-mono-data text-[10px] text-[var(--ink-muted)]">
                              {pageIndex + 1}
                            </span>
                            <span className="min-w-0 flex-1 break-all font-mono-data" title={importSourcePath(entry.file)}>
                              {importSourcePath(entry.file)}
                            </span>
                            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                              <button
                                type="button"
                                aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页上移`}
                                disabled={row.frozen || pageIndex === 0}
                                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                                onClick={() => moveDraftFile(row.localId, pageIndex, -1)}
                              >
                                上移
                              </button>
                              <button
                                type="button"
                                aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页下移`}
                                disabled={row.frozen || pageIndex === row.entries.length - 1}
                                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                                onClick={() => moveDraftFile(row.localId, pageIndex, 1)}
                              >
                                下移
                              </button>
                              <button
                                type="button"
                                aria-label={`删除第 ${row.label} 卷第 ${pageIndex + 1} 页`}
                                disabled={row.frozen || row.entries.length <= 1}
                                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] disabled:opacity-40"
                                onClick={() => removeDraftFile(row.localId, pageIndex)}
                              >
                                删页
                              </button>
                            </span>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
