import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { MistakeHistoryQuery, StudentMistakeView } from '@hongbi/schema';
import { Button, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { MultiSelectFilter } from '@/components/ui/multi-select-filter';
import { Checkbox } from '@/components/ui/controls';
import { studentApi } from '@/lib/studentApi';
import { schoolDay } from '../batches/desk/AssessmentFields';
import {
  historyTimeWindowOptions,
  historyWindowRange,
  type HistoryTimeWindow,
} from '../mistakes/assessment';

interface Props {
  scope: MistakeHistoryQuery;
  selectedSources: readonly string[];
  mistakes: readonly StudentMistakeView[];
  loading: boolean;
  onChange: (next: MistakeHistoryQuery, nextSources: string[]) => void;
}

const SOURCE_OPTIONS = [
  { value: 'homework', label: '平时作业' },
  { value: 'exit_ticket', label: '出门考' },
  { value: 'exam', label: '阶段考试' },
] as const;

export function sourcesToApiParam(sources: readonly string[]): MistakeHistoryQuery['source'] | undefined {
  const uniq = [...new Set(sources)];
  if (!uniq.length || uniq.length >= 3) return undefined;
  if (uniq.length === 1) return uniq[0] as MistakeHistoryQuery['source'];
  if (uniq.includes('homework') && uniq.includes('exit_ticket')) return 'daily';
  return undefined;
}

export function StudentHistoryControls({ scope, selectedSources, mistakes, loading, onChange }: Props) {
  const [timeWindow, setTimeWindow] = useState<HistoryTimeWindow>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [includeAnswers, setIncludeAnswers] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const today = schoolDay();
  const custom = timeWindow === 'custom';
  const valid = Boolean(from && to && from < to);

  const download = useMutation({
    mutationFn: (preview: boolean) =>
      studentApi.downloadMistakeWorksheet(mistakes.map((item) => item.id), scope, includeAnswers, preview),
  });

  useEffect(() => {
    if (!download.data || !('size' in download.data)) return;
    const url = URL.createObjectURL(download.data);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [download.data]);

  const includeUndated = scope.includeUndated === true || scope.includeUndated === 'true';

  function updateWindow(next: HistoryTimeWindow) {
    setTimeWindow(next);
    download.reset();
    setPreviewUrl('');
    const apiSource = sourcesToApiParam(selectedSources);
    const preserved = {
      ...(apiSource ? { source: apiSource } : {}),
      ...(includeUndated ? { includeUndated: true } : {}),
    };
    if (next === 'custom') {
      setFrom(scope.from ?? '');
      setTo(scope.to ?? '');
      return;
    }
    const [start, end] = historyWindowRange(today, next, '', '');
    if (!start) return onChange(apiSource ? { source: apiSource } : {}, [...selectedSources]);
    const window = next === '90d' ? 'quarter' : 'custom';
    onChange({ ...preserved, window, from: start, to: end }, [...selectedSources]);
  }

  function updateSources(nextSources: string[]) {
    download.reset();
    setPreviewUrl('');
    const apiSource = sourcesToApiParam(nextSources);
    const { source: _prev, ...rest } = scope;
    onChange(apiSource ? { ...rest, source: apiSource } : rest, nextSources);
  }

  function updateIncludeUndated(checked: boolean) {
    download.reset();
    setPreviewUrl('');
    const { includeUndated: _prev, ...rest } = scope;
    onChange(checked ? { ...rest, includeUndated: true } : rest, [...selectedSources]);
  }

  const pendingRange = custom && (!valid || from !== scope.from || to !== scope.to);
  const canExport = !loading && !pendingRange && mistakes.length > 0 && mistakes.length <= 200;

  return (
    <section aria-label="时间范围与导出二刷卷" className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="复习时间"
          size="md"
          className="min-h-[44px] w-44 bg-[var(--bg-surface)] max-sm:w-full"
          value={timeWindow}
          options={historyTimeWindowOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
          onValueChange={(val) => updateWindow(val as HistoryTimeWindow)}
        />
        <MultiSelectFilter
          label="来源"
          ariaLabel="测评来源"
          allLabel="全部来源"
          size="md"
          className="min-h-[44px] bg-[var(--bg-surface)]"
          options={SOURCE_OPTIONS}
          value={selectedSources}
          onChange={updateSources}
        />
        {custom && (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="date"
              aria-label="开始日期"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="min-h-[44px] w-40 bg-[var(--bg-surface)]"
            />
            <span className="text-xs text-[var(--ink-muted)]">至</span>
            <Input
              type="date"
              aria-label="结束日期（不含）"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="min-h-[44px] w-40 bg-[var(--bg-surface)]"
            />
            <Button
              type="button"
              size="md"
              variant="secondary"
              disabled={!valid}
              className="min-h-[44px]"
              onClick={() => {
                download.reset();
                setPreviewUrl('');
                const apiSource = sourcesToApiParam(selectedSources);
                onChange(
                  {
                    ...(apiSource ? { source: apiSource } : {}),
                    ...(includeUndated ? { includeUndated: true } : {}),
                    window: 'custom',
                    from,
                    to,
                  },
                  [...selectedSources],
                );
              }}
            >
              应用日期
            </Button>
          </div>
        )}
        {scope.from && (
          <span className="text-xs text-[var(--ink-muted)]">
            {scope.from} 至 {scope.to}（不含）
          </span>
        )}
        {custom && !valid && (
          <span role="status" className="text-xs text-[var(--verdict-review)]">
            请填写起止日期，开始日期须早于结束日期。
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {scope.from && (
          <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 text-xs text-[var(--ink-secondary)]">
            <Checkbox checked={includeUndated} onCheckedChange={(v) => updateIncludeUndated(v === true)} />
            含早期未标日期错题
          </label>
        )}
        {mistakes.length > 0 && (
          <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 text-xs text-[var(--ink-secondary)]">
            <Checkbox checked={includeAnswers} onCheckedChange={(v) => setIncludeAnswers(v === true)} />
            附已开放的答案与解析
          </label>
        )}
        {canExport && (
          <>
            <Button
              type="button"
              variant="secondary"
              disabled={download.isPending}
              className="min-h-[44px]"
              onClick={() => download.mutate(true)}
            >
              打印 / 另存为 PDF
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={download.isPending}
              className="min-h-[44px]"
              onClick={() => download.mutate(false)}
            >
              导出 A4 二刷卷 · {mistakes.length} 题
            </Button>
          </>
        )}
        {download.isPending && <span role="status" className="text-xs text-[var(--ink-muted)]">正在生成二刷卷…</span>}
        {mistakes.length > 200 && <span className="text-xs text-[var(--verdict-review)]">单次最多导出 200 题，请缩小范围。</span>}
      </div>

      {scope.from && !includeUndated && (
        <p role="status" className="text-xs text-[var(--ink-secondary)]">
          {!loading && !mistakes.length
            ? '当前时间范围暂无已标日期错题。若早期错题未标注测评日期，可勾选「含早期未标日期错题」或'
            : '若早期错题未标注测评日期，可勾选「含早期未标日期错题」或'}
          <button
            type="button"
            className="ml-1 text-[var(--brand-ink)] underline underline-offset-2 cursor-pointer"
            onClick={() => updateWindow('all')}
          >
            切回「全部时间」
          </button>
          一并查看。
        </p>
      )}

      {previewUrl && (
        <ModalDialog
          open
          widthClass="max-w-4xl"
          title="A4 二刷卷预览"
          onOpenChange={(open) => {
            if (!open) {
              setPreviewUrl('');
              download.reset();
            }
          }}
        >
          <iframe title="二刷练习卷" src={previewUrl} sandbox="allow-modals allow-scripts" className="h-[70vh] w-full" />
        </ModalDialog>
      )}
      {download.error && <p role="alert" className="text-xs text-[var(--verdict-wrong)]">{download.error.message}</p>}
    </section>
  );
}
