import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaxonomyNode } from '@hongbi/schema';
import { Input, Select } from '@/components/ui/primitives';
import { taxonomyApi } from '@/lib/taxonomyApi';
import { createTopicKey, taxonomyRows, useTaxonomy } from './taxonomy';

type PickerProps = {
  subject: string;
  value: string[];
  onChange: (names: string[]) => void;
};

export function TaxonomyPicker({ subject, value, onChange }: PickerProps) {
  const id = useId();
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [parent, setParent] = useState('');
  const [open, setOpen] = useState(false);
  const tree = useTaxonomy(subject, true);
  const rows = taxonomyRows(tree.data ?? []);
  const officialNames = new Set((tree.data ?? []).map(node => node.name));
  const name = search.trim();
  const exact = tree.data?.find(node => node.name === name);
  const matches = rows.filter(row => row.path.toLowerCase().includes(name.toLowerCase()));
  const selected = [...new Set(value)];
  const hasCandidate = tree.isSuccess && selected.some(label => !officialNames.has(label));

  function add(label: string) {
    if (!selected.includes(label)) onChange([...selected, label]);
    setSearch('');
  }

  const create = useMutation({
    mutationFn: taxonomyApi.create,
    mutationKey: createTopicKey,
    onSuccess: (node) => {
      client.setQueryData<TaxonomyNode[]>(['taxonomy', subject], (nodes = []) =>
        [...nodes.filter(item => item.id !== node.id), node]);
      void client.invalidateQueries({ queryKey: ['taxonomy'] });
    },
  });

  function accept() {
    if (!name || create.isPending || tree.isLoading || !tree.isSuccess) return;
    if (exact) add(exact.name);
    else create.mutate({ name, subject, parentId: parent || null }, { onSuccess: node => add(node.name) });
  }

  function adoptCandidate(label: string) {
    if (!label || create.isPending || !tree.isSuccess || officialNames.has(label)) return;
    create.mutate({ name: label, subject, parentId: parent || null });
  }

  return (
    <fieldset className="min-w-0 space-y-2 text-sm" disabled={create.isPending}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <label htmlFor={id} className="text-xs font-medium text-[var(--ink-secondary)]">知识点标签</label>
        <span className="text-xs text-[var(--ink-muted)]">
          {hasCandidate
            ? '虚线为 AI 候选建议，点「＋采纳」才入正式考点库'
            : selected.length > 1
              ? '点次考点可设为主考点'
              : '正式考点由人工维护'}
        </span>
      </div>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selected.map((label, index) => {
            const isCandidate = tree.isSuccess && !officialNames.has(label);
            return (
              <span key={label} className={isCandidate
                ? 'flex items-center gap-1 rounded border border-dashed border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--ink-secondary)]'
                : index === 0
                  ? 'flex items-center rounded bg-[var(--brand-tint)] px-2 text-xs font-semibold text-[var(--brand-ink)]'
                  : 'flex items-center rounded bg-[var(--bg-subtle)] px-2 text-xs text-[var(--ink-primary)]'}>
                <button type="button" className="break-all py-1 cursor-pointer" aria-pressed={index === 0}
                  aria-label={index ? '设为主考点 ' + label : '主考点 ' + label}
                  title={index ? '点击设为主考点' : '主考点'}
                  onClick={() => onChange([label, ...selected.filter(item => item !== label)])}>
                  {index === 0 ? '主 · ' : '次 · '}{label}
                </button>
                {isCandidate && (
                  <>
                    <span className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-xs text-[var(--ink-muted)]">
                      AI 候选
                    </span>
                    <button
                      type="button"
                      className="font-medium text-[var(--brand)] hover:underline cursor-pointer"
                      aria-label={'纳为正式考点 ' + label}
                      title="将该候选词加入正式考点树"
                      onClick={() => adoptCandidate(label)}
                    >
                      ＋采纳
                    </button>
                  </>
                )}
                <button type="button" className="pl-1.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                  aria-label={'移除 ' + label}
                  onClick={() => onChange(selected.filter(item => item !== label))}>×</button>
              </span>
            );
          })}
        </div>
      )}
      <div className="flex items-center gap-2">
        <Input id={id} value={search} maxLength={200} placeholder="搜索正式考点，或输入新考点名称后回车创建"
          className="min-w-0 flex-1" aria-expanded={open} aria-controls={id + '-options'}
          onFocus={() => setOpen(true)}
          onChange={event => { setSearch(event.target.value); setOpen(true); create.reset(); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              accept();
            }
            if (event.key === 'Escape' && open) {
              event.stopPropagation();
              setOpen(false);
            }
          }} />
        <button type="button" className="shrink-0 text-xs font-medium text-[var(--brand)] cursor-pointer" onClick={() => setOpen(!open)}>
          {open ? '收起' : '选考点'}
        </button>
      </div>
      {open && (
        <div id={id + '-options'} className="space-y-2 rounded border border-[var(--border-default)] p-2 text-xs">
          {tree.isLoading && <p role="status">正在读取考点…</p>}
          {tree.error && <button type="button" className="text-[var(--brand)]" onClick={() => void tree.refetch()}>读取失败，重试</button>}
          <div className="max-h-44 overflow-y-auto">
            {matches.map(({ node, path }) => (
              <button type="button" key={node.id} aria-pressed={selected.includes(node.name)}
                className="block w-full break-all rounded px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] aria-pressed:font-medium aria-pressed:text-[var(--brand)]"
                onClick={() => add(node.name)}>
                {path}{selected.includes(node.name) && ' ✓'}
              </button>
            ))}
          </div>
          {!rows.length && tree.isSuccess && <p className="text-[var(--ink-muted)]">暂无正式考点，输入名称可人工新建第一个考点</p>}
          {name && !exact && tree.isSuccess && (
            <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-default)] pt-2">
              <Select
                aria-label="新考点的上级分类"
                size="sm"
                className="min-w-0 flex-1"
                value={parent}
                onValueChange={setParent}
                options={[
                  { value: '', label: '顶层分类' },
                  ...rows.map(({ node, path }) => ({ value: node.id, label: path })),
                ]}
              />
              <button type="button" className="font-medium text-[var(--brand)] cursor-pointer" onClick={accept}>新建并选用</button>
            </div>
          )}
          {create.error && <p role="alert" className="text-[var(--verdict-wrong)]">{create.error.message}</p>}
        </div>
      )}
    </fieldset>
  );
}
