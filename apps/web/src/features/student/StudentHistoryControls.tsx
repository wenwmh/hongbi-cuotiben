import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { MistakeHistoryQuery, StudentMistakeView } from '@hongbi/schema';
import { ModalDialog } from '@/components/ui/primitives';
import { studentApi } from '@/lib/studentApi';
import { reviewPeriods, reviewRange } from '../mistakes/assessment';

interface Props {
  scope: MistakeHistoryQuery;
  mistakes: readonly StudentMistakeView[];
  loading: boolean;
  onChange: (next: MistakeHistoryQuery) => void;
}

const sourceOptions = [
  { value: '', label: '全部来源' },
  { value: 'daily', label: '作业+出门考' },
  { value: 'homework', label: '平时作业' },
  { value: 'exit_ticket', label: '出门考' },
  { value: 'exam', label: '阶段考试' },
] as const;

export function StudentHistoryControls({ scope, mistakes, loading, onChange }: Props) {
  const [period, setPeriod] = useState('全部时间');
  const [year, setYear] = useState(new Date().getFullYear());
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [includeAnswers, setIncludeAnswers] = useState(false);
  const custom = period === '自定义日期';
  const valid = Boolean(from && to && from < to);
  const [previewUrl, setPreviewUrl] = useState('');
  const download = useMutation({
    mutationFn: (preview: boolean) =>
      studentApi.downloadMistakeWorksheet(mistakes.map(item => item.id), scope, includeAnswers, preview),
  });
  useEffect(() => {
    if (!download.data || !('size' in download.data)) return;
    const url = URL.createObjectURL(download.data);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [download.data]);

  const includeUndated = scope.includeUndated === true || scope.includeUndated === 'true';

  function update(next: string, nextYear: number) {
    setPeriod(next);
    setYear(nextYear);
    download.reset();
    setPreviewUrl('');
    const preserved = {
      ...(scope.source ? { source: scope.source } : {}),
      ...(includeUndated ? { includeUndated: true } : {}),
    };
    if (next === '自定义日期') {
      setFrom(scope.from ?? '');
      setTo(scope.to ?? '');
      return;
    }
    const [start, end] = reviewRange(nextYear, next, '', '');
    if (!start) return onChange(scope.source ? { source: scope.source } : {});
    const window = next.endsWith('季度') ? 'quarter' : next.endsWith('期中') ? 'midterm' : 'final';
    onChange({ ...preserved, window, from: start, to: end });
  }

  function updateSource(nextSource: string) {
    download.reset();
    setPreviewUrl('');
    const { source: _prev, ...rest } = scope;
    onChange(nextSource ? { ...rest, source: nextSource as MistakeHistoryQuery['source'] } : rest);
  }

  function updateIncludeUndated(checked: boolean) {
    download.reset();
    setPreviewUrl('');
    const { includeUndated: _prev, ...rest } = scope;
    onChange(checked ? { ...rest, includeUndated: true } : rest);
  }

  const field = 'min-h-[44px] rounded border border-[var(--border-default)] bg-white px-2 text-sm';
  const pendingRange = custom && (!valid || from !== scope.from || to !== scope.to);
  const disabled = loading || pendingRange || download.isPending || !mistakes.length || mistakes.length > 200;
  const sourceValue = scope.source && scope.source !== 'all' ? scope.source : '';
  return <section aria-label="校历复习窗口" className="space-y-2 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <select className={field} aria-label="复习时间" value={period} onChange={e => update(e.target.value, year)}>
        {reviewPeriods.map(name => <option key={name}>{name}</option>)}
      </select>
      <select className={field} aria-label="测评来源" value={sourceValue} onChange={e => updateSource(e.target.value)}>
        {sourceOptions.map(option => <option key={option.value || 'all'} value={option.value}>{option.label}</option>)}
      </select>
      {custom ? <>
        <input type="date" className={field} aria-label="开始日期" value={from} onChange={e => setFrom(e.target.value)} />
        至
        <input type="date" className={field} aria-label="结束日期（不含）" value={to} onChange={e => setTo(e.target.value)} />
        <button className={field} disabled={!valid} onClick={() => {
          download.reset();
          setPreviewUrl('');
          onChange({
            ...(scope.source ? { source: scope.source } : {}),
            ...(includeUndated ? { includeUndated: true } : {}),
            window: 'custom', from, to,
          });
        }}>应用日期</button>
      </> : scope.from && <select className={field} aria-label="年份" value={year} onChange={e => update(period, Number(e.target.value))}>
        {Array.from({ length: 12 }, (_, i) => new Date().getFullYear() - i).map(value =>
          <option key={value} value={value}>{value} 年</option>)}
      </select>}
      {scope.from && <span className="text-xs">当前范围 {scope.from} 至 {scope.to}（不含）</span>}
      {custom && !valid && <span role="status">请填写起止日期，开始日期须早于结束日期（不含）。</span>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      {scope.from && (
        <label className="inline-flex min-h-[44px] items-center gap-1.5">
          <input
            type="checkbox"
            checked={includeUndated}
            onChange={e => updateIncludeUndated(e.target.checked)}
          />
          含早期未标日期错题
        </label>
      )}
      <label className="inline-flex min-h-[44px] items-center gap-1.5">
        <input type="checkbox" checked={includeAnswers} onChange={e => setIncludeAnswers(e.target.checked)} />
        附已开放的答案与解析
      </label>
      <button className={field + ' disabled:opacity-50'} disabled={disabled} onClick={() => download.mutate(true)}>
        打印 / 另存为 PDF
      </button>
      <button className={field + ' disabled:opacity-50'} disabled={disabled} onClick={() => download.mutate(false)}>
        导出 A4 二刷卷 · {mistakes.length} 题
      </button>
      {download.isPending && <span role="status">正在生成二刷卷…</span>}
      {mistakes.length > 200 && <span>单次最多导出 200 题，请缩小范围。</span>}
    </div>
    {scope.from && !includeUndated && (
      <p role="status" className="text-xs text-[var(--ink-secondary)]">
        {!loading && !mistakes.length
          ? '当前校历窗口暂无已标日期错题。若早期错题未标注测评日期，可勾选「含早期未标日期错题」或'
          : '若早期错题未标注测评日期，可勾选「含早期未标日期错题」或'}
        <button
          type="button"
          className="ml-1 text-[var(--brand-ink)] underline underline-offset-2"
          onClick={() => update('全部时间', year)}
        >
          切回「全部时间」
        </button>
        一并纳入二刷卷。
      </p>
    )}
    {previewUrl && <ModalDialog open widthClass="max-w-4xl" title="A4 二刷卷预览" onOpenChange={open => {
      if (!open) {
        setPreviewUrl('');
        download.reset();
      }
    }}>
      <iframe title="二刷练习卷" src={previewUrl} sandbox="allow-modals allow-scripts" className="h-[70vh] w-full" />
    </ModalDialog>}
    {download.error && <p role="alert">{download.error.message}</p>}
  </section>;
}
