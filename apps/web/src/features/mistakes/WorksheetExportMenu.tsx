import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { triggerBlobDownload } from '@/lib/api';
import { getSessionAbortSignal } from '@/lib/sessionChanges';
import type { HistoryRow } from './assessment';
import type { RedoScope } from './redoWord';
import { ChevronDown, Download } from 'lucide-react';
import { useToast } from '@/app/providers';
import { Button } from '@/components/ui/primitives';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { paperExportApi, type WorksheetExportFormat } from '@/lib/paperExportApi';
import { StaleSessionError } from '@/lib/sessionChanges';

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

export function HistoryExportMenu({ classId, name, scope, selected, disabled }: {
  classId?: string;
  name: string;
  scope: RedoScope;
  selected: HistoryRow[];
  disabled: boolean;
}) {
  const [progress, setProgress] = useState('');
  const download = useMutation({
    mutationFn: async (kind: 'word' | 'class' | 'tex') => {
      const signal = getSessionAbortSignal();
      const title = name + ' · 错题二刷练习卷';
      if (kind === 'tex') {
        return paperExportApi.downloadWorksheetExport({
          title, format: 'tex_zip', includeAnswers: false,
          questionResultIds: selected.map(q => q.questionResultId),
        }, { signal });
      }
      if (kind === 'class' && classId) {
        const { classRedoArchive } = await import('./redoArchive');
        signal.throwIfAborted();
        const zip = await classRedoArchive(classId, scope, signal,
          (done, total) => setProgress(`正在生成第 ${done + 1} / ${total} 份`));
        signal.throwIfAborted();
        triggerBlobDownload(zip, [scope.className, scope.period, scope.source, '二刷卷.zip'].join('-'));
        return;
      }
      const { redoWord } = await import('./redoWord');
      const doc = await redoWord(name, scope, selected);
      signal.throwIfAborted();
      triggerBlobDownload(doc, title + '.docx');
    },
    onSettled: () => setProgress(''),
  });
  const busy = disabled || download.isPending;
  return <>
    <button className="hb-btn" disabled={!selected.length || busy} onClick={() => download.mutate('word')}>
      <Download size={15} /> 导出无答案 Word · {selected.length} 题
    </button>
    <button className="hb-btn" disabled={!classId || busy} onClick={() => download.mutate('class')}
      title="按当前时间、来源和考点筛选，每位有错题的学生一份 Word，附全班汇总清单">
      {progress || '全班无答案二刷卷 ZIP'}
    </button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="hb-btn" disabled={!selected.length || busy}>更多导出 <ChevronDown size={14} /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => download.mutate('tex')}>导出无答案 TeX 压缩包</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {download.error && <p role="alert" className="hb-risk">{download.error.message}</p>}
  </>;
}
