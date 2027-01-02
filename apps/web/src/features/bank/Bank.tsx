import { useRef } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { Camera, Download, PenLine, Search, SlidersHorizontal, Upload } from 'lucide-react';
import { Switch } from '@/components/ui/controls';
import { Button, Input, Select } from '@/components/ui/primitives';
import { PageHeader } from '@/components/ui/page-header';
import { OverflowMenu } from '@/components/ui/overflow-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { QuestionArchive, type QuestionArchiveHandle } from './QuestionArchive';
import { BuilderRoute } from './BuilderRoute';
import { useBank, type BankProps } from './useBank';
import { BankFilters } from './BankFilters';
import { BankResults } from './BankResults';
import { Basket } from './Basket';
import { BankDialogs } from './BankDialogs';
import './workspace.css';
import './bank.css';

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'verified', label: '已入库' },
  { value: 'candidate', label: '待确认' },
  { value: 'incomplete', label: '待补全' },
] as const;

const typeOptions = ['全部', '选择', '填空', '解答', '证明', '判断'].map((v) => ({ value: v, label: v === '全部' ? '全部题型' : v }));
const levelOptions = ['全部', '基础', '中等', '压轴'].map((v) => ({ value: v, label: v === '全部' ? '全部难度' : v }));
const attrOptions = ['全部', '平时作业', '出门考', '班级高频错题'].map((v) => ({ value: v, label: v === '全部' ? '全部属性' : v }));

export function Bank(props: BankProps) {
  const bank = useBank(props);
  const archiveRef = useRef<QuestionArchiveHandle>(null);
  const {
    upload, query, setQuery, term, setTerm, filters, offset, setSimilar,
    setEditing, setPhoto, building, search, root, photos, remaining, classroom, feed,
    rates, page, custom, ranked, resetFocus, filter,
  } = bank;

  if (building) return <BuilderRoute bank={bank} />;

  const extraFilterCount =
    Number(filters.type !== '全部') +
    Number(filters.level !== '全部') +
    Number(filters.attribute !== '全部') +
    Number(filters.hide);

  return (
    <div ref={root} className="hb-work hb-bank" data-slot="question-pool-workbench">
      <PageHeader
        title="题库挑题"
        titleAriaLabel="题库"
        className="hb-head"
        meta={
          remaining || photos.missing ? (
            <button type="button" className="hb-link px-0 text-[12px]" onClick={() => setPhoto(true)}>
              {remaining ? '继续处理 ' + remaining + ' 道拍照题' : '查看拍照草稿'}
              {photos.storage === 'memory' && '（暂存失败）'}
              {!!photos.missing && '（' + photos.missing + ' 道未恢复）'}
            </button>
          ) : undefined
        }
        actions={
          <>
            <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
              <PenLine className="h-3.5 w-3.5" aria-hidden="true" />
              手动录题
            </Button>
            <OverflowMenu
              label="更多"
              ariaLabel="更多录题与归档操作"
              items={[
                {
                  id: 'photo',
                  label: '单题拍照录题',
                  icon: <Camera className="h-3.5 w-3.5" aria-hidden="true" />,
                  onSelect: () => setPhoto(true),
                },
                {
                  id: 'export-zip',
                  label: '导出题库归档包 (ZIP)',
                  icon: <Download className="h-3.5 w-3.5" aria-hidden="true" />,
                  separatorBefore: true,
                  onSelect: () => archiveRef.current?.openExport(),
                },
                {
                  id: 'import-zip',
                  label: '导入题库归档包 (ZIP)',
                  icon: <Upload className="h-3.5 w-3.5" aria-hidden="true" />,
                  onSelect: () => archiveRef.current?.openImport(),
                },
              ]}
            />
            <Button size="sm" variant="primary" onClick={upload}>
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              录入试卷
            </Button>
          </>
        }
      />

      <QuestionArchive ref={archiveRef} headless selected={bank.selected.map((q) => q.id)} />

      <div className="hb-bank-grid">
        <BankFilters bank={bank} />
        <section className="hb-stack min-w-0" aria-label="题目列表">
          <div className="hb-panel flex flex-wrap items-center gap-2 px-3 py-2.5">
            <form
              className="flex min-w-[200px] flex-1 items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                resetFocus();
                setSimilar(undefined);
                setTerm(query.trim());
                if (query.trim() === term && !offset) void (custom && (term || filters.topic) ? ranked : page).refetch();
                search.current?.focus();
              }}
            >
              <Input
                ref={search}
                aria-label="搜索题库题目"
                placeholder="搜索题干、公式或考点…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 flex-1 text-[13px]"
              />
              <Button size="sm" variant="secondary" type="submit" className="h-8 shrink-0">
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                搜索
              </Button>
            </form>

            <SegmentedControl
              aria-label="入库状态"
              size="sm"
              value={filters.status}
              options={[...statusOptions]}
              onValueChange={(status) => filter({ status: status as typeof filters.status })}
            />

            <PopoverPrimitive.Root>
              <PopoverPrimitive.Trigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-label="更多筛选"
                  className={extraFilterCount > 0 ? 'h-8 border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]' : 'h-8'}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                  筛选{extraFilterCount > 0 ? ` (${extraFilterCount})` : ''}
                </Button>
              </PopoverPrimitive.Trigger>
              <PopoverPrimitive.Portal>
                <PopoverPrimitive.Content
                  align="end"
                  sideOffset={5}
                  className="hb-pop-in z-[70] w-64 space-y-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--ink-primary)] shadow-[var(--shadow-popover)]"
                >
                  <div className="space-y-1">
                    <span className="font-medium text-[var(--ink-secondary)]">题型</span>
                    <Select aria-label="题型" size="sm" value={filters.type} options={typeOptions} onValueChange={(type) => filter({ type })} />
                  </div>
                  <div className="space-y-1">
                    <span className="font-medium text-[var(--ink-secondary)]">难度</span>
                    <Select aria-label="难度" size="sm" value={filters.level} options={levelOptions} onValueChange={(level) => filter({ level })} />
                  </div>
                  <div className="space-y-1">
                    <span className="font-medium text-[var(--ink-secondary)]">属性</span>
                    <Select aria-label="属性" size="sm" value={filters.attribute} options={attrOptions} onValueChange={(attribute) => filter({ attribute })} />
                  </div>
                  <label className="flex cursor-pointer items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2.5 text-[12px] text-[var(--ink-secondary)]">
                    <span>隐藏已有判分的题</span>
                    <Switch
                      disabled={!classroom || feed.isLoading || rates.isLoading}
                      checked={filters.hide}
                      onCheckedChange={(hide) => filter({ hide })}
                    />
                  </label>
                </PopoverPrimitive.Content>
              </PopoverPrimitive.Portal>
            </PopoverPrimitive.Root>
          </div>
          <BankResults bank={bank} />
        </section>
        <Basket bank={bank} />
      </div>
      <BankDialogs bank={bank} />
    </div>
  );
}
