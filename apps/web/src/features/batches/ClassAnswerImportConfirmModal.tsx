import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { UserPlus } from 'lucide-react';
import { useToast } from '@/app/providers';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import type { ClassAnswerImportSummary } from '@/lib/classAnswerImport';
import { isScannableRasterImage } from '@/lib/files';
import {
  detachDraftEntry,
  mergeAllDrafts,
  mergeTwoDrafts,
  moveDraftEntry,
  removeDraftEntry,
  reorderDraftEntries,
  replaceDraftEntries,
  type DraftFileEntry,
  type PendingSubmissionDraft,
} from './import/draftActions';
import { ImportRow } from './import/ImportRow';

export type { DraftFileEntry, PendingSubmissionDraft };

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
    ? 'md:grid-cols-[minmax(0,1.3fr)_minmax(110px,1fr)_minmax(150px,1.1fr)_minmax(180px,1.5fr)_auto]'
    : 'md:grid-cols-[minmax(0,1.5fr)_minmax(140px,1fr)_minmax(210px,1.6fr)_auto]';

  const pageCount = pendingDrafts.reduce((total, draft) => total + draft.entries.length, 0);
  const hasFrozenDraft = pendingDrafts.some((draft) => draft.frozen);

  const missingNamesDrafts = useMemo(() => {
    if (!hasClass) return [];
    const rosterNames = new Set(
      students.flatMap((s) => [s.displayName?.trim().toLowerCase(), s.username.trim().toLowerCase()]).filter(Boolean),
    );
    return pendingDrafts.filter(
      (d) =>
        !d.frozen &&
        !d.studentId &&
        !d.createMissingStudent &&
        !d.confirmedUnbound &&
        d.label.trim().length > 0 &&
        !rosterNames.has(d.label.trim().toLowerCase()),
    );
  }, [hasClass, pendingDrafts, students]);

  const autoCreateAllMissing = () => {
    const ids = new Set(missingNamesDrafts.map((d) => d.localId));
    setPendingDrafts((prev) =>
      prev.map((d) =>
        ids.has(d.localId)
          ? {
              ...d,
              createMissingStudent: true,
              confirmedUnbound: false,
              needsDecision: false,
              matchNote: `提交前将自动新建本班学生「${d.label.trim()}」并绑定`,
            }
          : d,
      ),
    );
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
    const matchedCount = new Set(pendingDrafts.map((draft) => draft.studentId).filter(Boolean)).size;
    const pendingCreateCount = pendingDrafts.filter((draft) => draft.createMissingStudent && !draft.studentId).length;
    const needsConfirmationCount = pendingDrafts.filter(
      (draft) => !draft.studentId && !draft.confirmedUnbound && !draft.createMissingStudent,
    ).length;
    return {
      ...importSummary,
      groupCount: pendingDrafts.length,
      matchedCount: matchedCount + pendingCreateCount,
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
          ? '按学生目录聚合的多页答卷默认整组提交；未建档姓名可一键自动录入本班并绑定，歧义项需手动确认。'
          : '确认答卷名称后将直接上传并自动启动整卷批改。'
      }
      widthClass="max-w-5xl"
      footer={
        <DialogActionBar>
          <Button variant="secondary" disabled={locked} onClick={onCancel}>
            取消
          </Button>
          <Button variant="brand" loading={locked} disabled={!canSubmit || !pendingDrafts.length} onClick={onSubmit}>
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
                <dt className="text-[12px] text-[var(--ink-muted)]">{label}</dt>
                <dd className="mt-0.5 font-mono-data text-lg font-semibold tabular-nums text-[var(--ink-primary)]">
                  {value}
                </dd>
              </div>
            ))}
          </section>
        )}

        {hasClass && missingNamesDrafts.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs">
            <span className="text-[var(--brand-ink)]">
              有 {missingNamesDrafts.length} 份答卷姓名尚未在班级花名册中
            </span>
            <Button size="sm" variant="secondary" disabled={locked} onClick={autoCreateAllMissing}>
              <UserPlus className="h-3.5 w-3.5" />
              将未建档姓名自动录入本班并绑定
            </Button>
          </div>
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
                onClick={() => {
                  const res = mergeAllDrafts(pendingDrafts, hasClass);
                  if (res.error) push(res.error, 'error');
                  else if (res.drafts) setPendingDrafts(res.drafts);
                }}
                className={`cursor-pointer rounded px-2.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                  pendingDrafts.length === 1 ? 'bg-[var(--brand)] text-white' : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                合并为 1 份整卷
              </button>
              <button
                type="button"
                disabled={hasFrozenDraft}
                onClick={() => {
                  if (hasFrozenDraft) return;
                  const allEntries = pendingDrafts.flatMap((d) => d.entries);
                  if (allEntries.length > 1) setPendingDrafts(buildDraftsFromEntries(allEntries, 'per_file'));
                }}
                className={`cursor-pointer rounded px-2.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                  pendingDrafts.length > 1 ? 'bg-[var(--brand)] text-white' : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                逐文件拆分
              </button>
            </div>
          </div>
        )}

        {duplicatePendingStudentIds.size > 0 && (
          <div className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]">
            存在多个行绑定了同一位学生，请改选或将其合并为同一份多页答卷。
          </div>
        )}

        {pendingDrafts.length === 1 &&
          (singleMergedFiles.length > 1 || (singleMergedFiles.length === 1 && isScannableRasterImage(singleMergedFiles[0]))) && (
            <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3">
              <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
                <span>
                  {singleMergedFiles.length > 1 ? '页面预览与顺序（可拖动或点箭头调整页序）' : '拍照答卷预览（支持去阴影白底或切边拉平）'}
                </span>
                <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                  共 {singleMergedFiles.length} 个文件
                </span>
              </div>
              <FileThumbStrip
                files={singleMergedFiles}
                disabled={Boolean(pendingDrafts[0].frozen)}
                onMove={(idx, delta) => setPendingDrafts((prev) => moveDraftEntry(prev, pendingDrafts[0].localId, idx, delta))}
                onReorderFiles={(ordered) => setPendingDrafts((prev) => reorderDraftEntries(prev, pendingDrafts[0].localId, ordered))}
                onReplaceFiles={(nextFiles) => setPendingDrafts((prev) => replaceDraftEntries(prev, pendingDrafts[0].localId, nextFiles))}
                onRemove={(idx) => setPendingDrafts((prev) => removeDraftEntry(prev, pendingDrafts[0].localId, idx, hasClass))}
                onDetachPage={(idx) => {
                  setPendingDrafts((prev) => detachDraftEntry(prev, pendingDrafts[0].localId, idx, hasClass, buildDraftsFromEntries));
                  push('已将该页拆出为独立答卷', 'info');
                }}
              />
            </div>
          )}

        <div className="rounded-[6px] border border-[var(--border-default)]">
          <div className={`hidden border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)] md:grid md:gap-3 ${columns}`}>
            <span>文件</span>
            <span>答卷显示名</span>
            {hasClass && <span>绑定学生</span>}
            <span>状态 / 确认</span>
            <span />
          </div>
          <div className="divide-y divide-[var(--border-default)]">
            {pendingDrafts.map((row) => (
              <ImportRow
                key={row.localId}
                row={row}
                allDrafts={pendingDrafts}
                columns={columns}
                hasClass={hasClass}
                students={students}
                onlineSubmittedStudentIds={onlineSubmittedStudentIds}
                duplicatePendingStudentIds={duplicatePendingStudentIds}
                isExistingStudentConflict={isExistingStudentConflict}
                setPendingDrafts={setPendingDrafts}
                onMergeInto={(from, target) => setPendingDrafts((prev) => mergeTwoDrafts(prev, from, target, hasClass))}
                onMoveFile={(id, idx, delta) => setPendingDrafts((prev) => moveDraftEntry(prev, id, idx, delta))}
                onRemoveFile={(id, idx) => setPendingDrafts((prev) => removeDraftEntry(prev, id, idx, hasClass))}
              />
            ))}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
