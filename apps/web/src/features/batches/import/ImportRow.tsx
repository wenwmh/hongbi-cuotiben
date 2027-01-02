import type { Dispatch, SetStateAction } from 'react';
import { AlertCircle, CheckCircle2, Merge, UserPlus, X } from 'lucide-react';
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
import { Button, Input, Select } from '@/components/ui/primitives';
import { importSourcePath } from '@/lib/classAnswerImport';
import type { PendingSubmissionDraft } from './draftActions';
import { ImportRowPages } from './ImportRowPages';

export const CREATE_INLINE_VALUE = '__create_inline__';

export interface ImportRowProps {
  row: PendingSubmissionDraft;
  allDrafts: PendingSubmissionDraft[];
  columns: string;
  hasClass: boolean;
  students: readonly { id: string; username: string; displayName?: string }[];
  onlineSubmittedStudentIds: ReadonlySet<string>;
  duplicatePendingStudentIds: ReadonlySet<string>;
  isExistingStudentConflict: (studentId: string, localId: string) => boolean;
  setPendingDrafts: Dispatch<SetStateAction<PendingSubmissionDraft[]>>;
  onMergeInto: (fromLocalId: string, targetLocalId: string) => void;
  onMoveFile: (localId: string, index: number, delta: -1 | 1) => void;
  onRemoveFile: (localId: string, index: number) => void;
}

export function ImportRow({
  row,
  allDrafts,
  columns,
  hasClass,
  students,
  onlineSubmittedStudentIds,
  duplicatePendingStudentIds,
  isExistingStudentConflict,
  setPendingDrafts,
  onMergeInto,
  onMoveFile,
  onRemoveFile,
}: ImportRowProps) {
  const isDup = Boolean(
    row.studentId &&
      (duplicatePendingStudentIds.has(row.studentId) ||
        isExistingStudentConflict(row.studentId, row.localId)),
  );
  const otherDrafts = allDrafts.filter((other) => other.localId !== row.localId);
  const trimmedLabel = row.label.trim();
  const exactMatchExists = students.some(
    (s) =>
      s.displayName?.trim().toLowerCase() === trimmedLabel.toLowerCase() ||
      s.username.trim().toLowerCase() === trimmedLabel.toLowerCase(),
  );
  const selectValue = row.createMissingStudent && !row.studentId ? CREATE_INLINE_VALUE : row.studentId;
  const patchRow = (updater: (d: PendingSubmissionDraft) => PendingSubmissionDraft) => {
    setPendingDrafts((prev) => prev.map((d) => (d.localId === row.localId ? updater(d) : d)));
  };

  return (
    <div
      className={`grid grid-cols-1 gap-3 px-3 py-3 text-xs md:items-start ${columns} ${
        row.matchKind === 'confirm' ? 'bg-[var(--verdict-review-tint)]/45' : ''
      }`}
    >
      <div
        className="min-w-0 font-mono-data text-[12px]"
        title={row.entries.map((e) => importSourcePath(e.file)).join(', ')}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 break-all">{importSourcePath(row.entries[0].file)}</span>
          {row.entries.length > 1 && (
            <span className="shrink-0 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]">
              {row.entries.length} 页
            </span>
          )}
        </div>
      </div>

      <div className="min-w-0">
        <span className="mb-1 block text-[12px] text-[var(--ink-muted)] md:hidden">答卷显示名</span>
        <Input
          value={row.label}
          disabled={row.frozen}
          onChange={(e) => patchRow((d) => ({ ...d, label: e.target.value }))}
          className="h-7 w-full max-sm:h-9 sm:text-xs max-sm:text-[16px]"
        />
      </div>

      {hasClass && (
        <div className="min-w-0">
          <span className="mb-1 block text-[12px] text-[var(--ink-muted)] md:hidden">绑定学生</span>
          <Select
            aria-label={`答卷 ${row.label} 绑定学生`}
            value={selectValue}
            disabled={row.frozen}
            onChange={(e) => {
              const nextId = e.target.value;
              if (nextId === CREATE_INLINE_VALUE) {
                patchRow((d) => ({
                  ...d,
                  studentId: '',
                  createMissingStudent: true,
                  confirmedUnbound: false,
                  needsDecision: false,
                  matchNote: `提交前将自动新建本班学生「${d.label.trim()}」并绑定`,
                  matchKind: 'unique',
                }));
                return;
              }
              const stu = students.find((s) => s.id === nextId);
              patchRow((d) => ({
                ...d,
                studentId: nextId,
                createMissingStudent: false,
                label: stu ? stu.displayName || stu.username : d.label,
                confirmedUnbound: false,
                needsDecision: !nextId,
                matchNote: stu ? `已指定：${stu.displayName || stu.username}` : '请选择学生、新建或勾选不绑定',
                matchKind: stu ? 'unique' : 'none',
              }));
            }}
            className={`h-7 w-full text-xs max-sm:h-9 max-sm:text-[16px] ${
              isDup
                ? 'border-[var(--verdict-wrong)]'
                : row.matchKind === 'confirm' && !row.createMissingStudent
                  ? 'border-[var(--verdict-review)] bg-[var(--verdict-review-tint)]/40'
                  : ''
            }`}
          >
            <option value="">— 选择班级学生 —</option>
            {!row.frozen && trimmedLabel && !exactMatchExists && (
              <option value={CREATE_INLINE_VALUE}>+ 按姓名新建「{trimmedLabel}」并绑定</option>
            )}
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

      <div className="min-w-0 text-[12px] [overflow-wrap:anywhere]">
        <span className="mb-1 block text-[12px] text-[var(--ink-muted)] md:hidden">状态 / 确认</span>
        {row.blockedReason && (
          <div className="mb-1.5 border-l-2 border-[var(--verdict-wrong)] bg-[var(--verdict-wrong-tint)]/60 px-2 py-1 leading-relaxed text-[var(--verdict-wrong)]">
            <AlertCircle className="mr-1 inline h-3 w-3" />
            {row.blockedReason}
          </div>
        )}
        {isDup ? (
          <span className="text-[var(--verdict-wrong)]">
            {onlineSubmittedStudentIds.has(row.studentId) ? '该学生已交在线作业' : '该学生重复或已有答卷'}
          </span>
        ) : row.frozen ? (
          <span className="text-[var(--brand)]">{row.matchNote}</span>
        ) : hasClass && !row.studentId && row.createMissingStudent ? (
          <span className="text-[var(--brand)]">
            <UserPlus className="mr-1 inline h-3.5 w-3.5" />
            将新建本班学生「{trimmedLabel}」并绑定
          </span>
        ) : hasClass && !row.studentId ? (
          <div className="space-y-1.5">
            {row.matchKind === 'confirm' && (
              <p className="font-semibold text-[var(--verdict-review)]">歧义高亮 · 待老师手动确认</p>
            )}
            <p className="text-[var(--verdict-review)]">{row.matchNote}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {trimmedLabel && !exactMatchExists && (
                <button
                  type="button"
                  className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--brand)] hover:underline"
                  onClick={() =>
                    patchRow((d) => ({
                      ...d,
                      createMissingStudent: true,
                      confirmedUnbound: false,
                      needsDecision: false,
                      matchNote: `提交前将自动新建本班学生「${d.label.trim()}」并绑定`,
                    }))
                  }
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  按姓名新建并绑定
                </button>
              )}
              <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-[var(--ink-secondary)]">
                <Checkbox
                  checked={row.confirmedUnbound}
                  onCheckedChange={(v) =>
                    patchRow((d) => ({ ...d, confirmedUnbound: Boolean(v), createMissingStudent: false }))
                  }
                />
                <span>确认不绑定学生账号</span>
              </label>
            </div>
          </div>
        ) : (
          <span className="text-[var(--verdict-correct)]">
            <CheckCircle2 className="mr-1 inline h-3 w-3" />
            {row.matchNote}
          </span>
        )}
      </div>

      <div className="flex items-center justify-end gap-1">
        {!row.frozen && otherDrafts.length === 1 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={Boolean(otherDrafts[0].blockedReason || otherDrafts[0].frozen)}
            aria-label={`并入「${otherDrafts[0].label}」`}
            title={`并入「${otherDrafts[0].label}」`}
            className="h-7 max-w-[116px] truncate whitespace-nowrap px-2 text-[12px]"
            onClick={() => onMergeInto(row.localId, otherDrafts[0].localId)}
          >
            <Merge className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">并入「{otherDrafts[0].label}」</span>
          </Button>
        )}
        {!row.frozen && otherDrafts.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" aria-label="并入其他答卷" className="h-7 whitespace-nowrap px-2 text-[12px]">
                <Merge className="h-3.5 w-3.5" />
                并入
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[220px]">
              <DropdownMenuLabel>将此行页面并入哪份答卷？</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {otherDrafts.map((other) => (
                <DropdownMenuItem
                  key={other.localId}
                  disabled={Boolean(other.blockedReason || other.frozen)}
                  onSelect={() => onMergeInto(row.localId, other.localId)}
                >
                  <span className="min-w-0 flex-1 truncate">{other.label}</span>
                  <span className="shrink-0 font-mono-data text-[12px] text-[var(--ink-muted)]">
                    {other.entries.length} 个文件
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!row.frozen && (
          <IconButton
            aria-label="移除"
            tooltip="移除该待上传行"
            tone="danger"
            onClick={() => setPendingDrafts((prev) => prev.filter((d) => d.localId !== row.localId))}
          >
            <X className="h-3.5 w-3.5" />
          </IconButton>
        )}
        {row.frozen && <span className="whitespace-nowrap text-[12px] text-[var(--ink-muted)]">已锁定重试</span>}
      </div>

      <ImportRowPages row={row} onMoveFile={onMoveFile} onRemoveFile={onRemoveFile} />
    </div>
  );
}
