import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Archive, ChevronDown, Download, FileArchive, FileText } from 'lucide-react';
import { triggerBlobDownload } from '@/lib/api';
import { getSessionAbortSignal, StaleSessionError } from '@/lib/sessionChanges';
import { paperExportApi, type WorksheetExportFormat } from '@/lib/paperExportApi';
import { useToast } from '@/app/providers';
import { Button } from '@/components/ui/primitives';
import { OverflowMenu } from '@/components/ui/overflow-menu';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { HistoryRow } from './assessment';
import type { RedoScope } from './redoWord';

type WorksheetSource = { mistakeIds: string[] } | { questionResultIds: string[] };

export function useWorksheetExport() {
  const { push } = useToast();
  const [pending, setPending] = useState(false);
  const current = useRef<AbortController | null>(null);

  const abort = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setPending(false);
  }, []);

  useEffect(() => abort, [abort]);

  async function download(
    title: string,
    source: WorksheetSource,
    includeAnswers: boolean,
    format: WorksheetExportFormat,
    includeStudentWrong?: boolean,
  ) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setPending(true);
    try {
      await paperExportApi.downloadWorksheetExport(
        {
          title, format, includeAnswers,
          ...(includeStudentWrong !== undefined ? { includeStudentWrong } : {}),
          ...source,
        },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        push(includeAnswers ? '已导出含配图和卷末答案的练习卷' : '已导出含配图的学生练习卷', 'success');
      }
    } catch (error) {
      if (controller.signal.aborted || error instanceof StaleSessionError || (error as Error)?.name === 'AbortError') {
        return;
      }
      push((error as Error).message || '导出失败', 'error');
    } finally {
      if (current.current === controller) {
        current.current = null;
        setPending(false);
      }
    }
  }

  return { pending, abort, download };
}

export function WorksheetExportMenu({
  exporter, title, source, includeAnswers, includeStudentWrong,
}: {
  exporter: ReturnType<typeof useWorksheetExport>;
  title: string;
  source: WorksheetSource;
  includeAnswers: boolean;
  includeStudentWrong?: boolean;
}) {
  const ids = 'mistakeIds' in source ? source.mistakeIds : source.questionResultIds;
  const disabled = exporter.pending || ids.length === 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="secondary" loading={exporter.pending} disabled={disabled} className="max-sm:min-h-[40px]">
          <Download className="h-3.5 w-3.5" />
          导出
          <ChevronDown className="h-3 w-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          disabled={disabled}
          onSelect={() => void exporter.download(title, source, includeAnswers, 'tex_zip', includeStudentWrong)}
        >
          导出排版文件与配图 (.zip)
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={disabled}
          onSelect={() => void exporter.download(title, source, includeAnswers, 'md_zip', includeStudentWrong)}
        >
          导出文本文档与配图 (.zip)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 班级级批量二刷卷打包按钮（归属左侧班级名册栏，不混入个人学生顶栏）。
 */
export function ClassRedoZipButton({
  classId,
  scope,
  disabled,
}: {
  classId?: string;
  scope: RedoScope;
  disabled: boolean;
}) {
  const { push } = useToast();
  const [progress, setProgress] = useState('');
  const download = useMutation({
    mutationFn: async () => {
      if (!classId) return;
      const signal = getSessionAbortSignal();
      const { classRedoArchive } = await import('./redoArchive');
      signal.throwIfAborted();
      const zip = await classRedoArchive(classId, scope, signal,
        (done, total) => setProgress(`正在打包 ${done + 1} / ${total}`));
      signal.throwIfAborted();
      const sourceLabel = scope.source || '全部来源';
      triggerBlobDownload(zip, [scope.className, scope.period, sourceLabel, '二刷卷.zip'].join('-'));
    },
    onError: (err) => push((err as Error).message || '全班二刷卷打包失败', 'error'),
    onSettled: () => setProgress(''),
  });
  return (
    <div className="space-y-1">
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={!classId || disabled || download.isPending}
        loading={download.isPending && !progress}
        title="按当前时间、来源和考点筛选，每位有错题的学生一份 Word，附全班汇总清单"
        className="w-full justify-center max-sm:min-h-[40px]"
        onClick={() => download.mutate()}
      >
        <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{progress || '打包全班二刷卷 ZIP'}</span>
      </Button>
      {download.error && (
        <p role="alert" className="text-[12px] text-[var(--verdict-wrong)]">
          {(download.error as Error).message}
        </p>
      )}
    </div>
  );
}

/**
 * 个人错题导出菜单（合并 Word 与排版包两个选项，消灭仅 1 项的假下拉；0 题时不渲染）。
 */
export function HistoryExportMenu({
  name,
  scope,
  selected,
  disabled,
}: {
  name: string;
  scope: RedoScope;
  selected: HistoryRow[];
  disabled: boolean;
}) {
  const { push } = useToast();
  const download = useMutation({
    mutationFn: async (kind: 'word' | 'tex') => {
      const signal = getSessionAbortSignal();
      const title = name + ' · 错题二刷练习卷';
      if (kind === 'tex') {
        return paperExportApi.downloadWorksheetExport({
          title, format: 'tex_zip', includeAnswers: false,
          questionResultIds: selected.map((q) => q.questionResultId),
        }, { signal });
      }
      const { redoWord } = await import('./redoWord');
      const doc = await redoWord(name, scope, selected);
      signal.throwIfAborted();
      triggerBlobDownload(doc, title + '.docx');
    },
    onError: (err) => push((err as Error).message || '导出失败', 'error'),
  });

  if (!selected.length) return null;
  const busy = disabled || download.isPending;

  return (
    <OverflowMenu
      label="导出文件"
      ariaLabel="导出文件"
      disabled={busy}
      loading={download.isPending}
      items={[
        {
          id: 'word',
          label: '导出无答案 Word (.docx)',
          icon: <FileText className="h-3.5 w-3.5" aria-hidden="true" />,
          onSelect: () => download.mutate('word'),
        },
        {
          id: 'tex',
          label: '导出排版包 (.zip)',
          icon: <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />,
          onSelect: () => download.mutate('tex'),
        },
      ]}
    />
  );
}
