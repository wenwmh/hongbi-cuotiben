import { useCallback, useEffect, useRef, useState } from 'react';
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
  ) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setPending(true);
    try {
      await paperExportApi.downloadWorksheetExport(
        { title, format, includeAnswers, ...source },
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
  exporter, title, source, includeAnswers,
}: {
  exporter: ReturnType<typeof useWorksheetExport>;
  title: string;
  source: WorksheetSource;
  includeAnswers: boolean;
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
          onSelect={() => void exporter.download(title, source, includeAnswers, 'tex_zip')}
        >
          导出排版文件与配图 (.zip)
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={disabled}
          onSelect={() => void exporter.download(title, source, includeAnswers, 'md_zip')}
        >
          导出文本文档与配图 (.zip)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
