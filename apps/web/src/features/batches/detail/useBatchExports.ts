import { useState } from 'react';
import { api, type ExportPdfMode } from '@/lib/api';
import { batchReviewApi } from '@/lib/batchReviewApi';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useBatchExports({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const { push } = useToast();
  const { batch } = detail;
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const handleExportMistakeWorksheets = async () => {
    if (!batch) return;
    setExporting('mistakes-zip');
    try {
      await batchReviewApi.downloadMistakeWorksheetsZip(batch.id, batch.title);
      push('已开始下载个人错题巩固卷 ZIP', 'success');
    } catch (err) {
      push((err as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  const handleExport = async (kind: 'csv' | 'zip', mode: ExportPdfMode = 'compact') => {
    if (!batch) return;
    const key = kind === 'csv' ? 'csv' : mode === 'detailed' ? 'zip-detailed' : 'zip';
    setExporting(key);
    try {
      await api.downloadBatchExport(batch.id, kind, batch.title, mode);
      push(
        kind === 'csv'
          ? '已开始下载成绩 CSV'
          : mode === 'detailed'
            ? '已开始下载讲评批注卷 ZIP'
            : '已开始下载全班批注 ZIP',
        'success',
      );
    } catch (err) {
      push((err as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  return { exportMenuOpen, setExportMenuOpen, exporting, handleExportMistakeWorksheets, handleExport };
}
