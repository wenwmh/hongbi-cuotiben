import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaxonomyNode } from '@hongbi/schema';
import { Input } from '@/components/ui/primitives';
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
  const tree = useTaxonomy(subject, open);
  const rows = taxonomyRows(tree.data ?? []);
  const name = search.trim();
  const exact = tree.data?.find(node => node.name === name);
  const matches = rows.filter(row => row.path.toLowerCase().includes(name.toLowerCase()));
  const selected = [...new Set(value)];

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

  return (
    <fieldset className="min-w-0 space-y-2 text-sm" disabled={create.isPending}>
      <label htmlFor={id} className="text-xs text-[var(--ink-secondary)]">知识点标签</label>
      {selected.length > 1 && <span className="ml-2 text-xs text-[var(--ink-muted)]">点次考点可设为主考点</span>}
      <div className="flex flex-wrap gap-1.5">
        {selected.map((label, index) => (
          <span key={label} className={index === 0
            ? 'flex items-center rounded bg-[var(--brand-tint)] px-2 font-semibold text-[var(--brand-ink)]'
            : 'flex items-center rounded bg-[var(--bg-subtle)] px-2'}>
            <button type="button" className="break-all py-1" aria-pressed={index === 0}
              aria-label={index ? '设为主考点 ' + label : '主考点 ' + label}
              title={index ? '点击设为主考点' : '主考点'}
              onClick={() => onChange([label, ...selected.filter(item => item !== label)])}>
              {index === 0 ? '主 · ' : '次 · '}{label}
            </button>
            <button type="button" className="pl-2" aria-label={'移除 ' + label}
              onClick={() => onChange(selected.filter(item => item !== label))}>×</button>
          </span>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Input id={id} value={search} maxLength={200} placeholder="搜索考点或输入名称后回车"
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
        <button type="button" className="text-[var(--brand)]" onClick={() => setOpen(!open)}>
          {open ? '收起' : '选考点'}
        </button>
      </div>
      {open && (
        <div id={id + '-options'} className="space-y-2 rounded border border-[var(--border-default)] p-2">
          {tree.isLoading && <p role="status">正在读取考点…</p>}
          {tree.error && <button type="button" onClick={() => void tree.refetch()}>读取失败，重试</button>}
          <div className="max-h-44 overflow-y-auto">
            {matches.map(({ node, path }) => (
              <button type="button" key={node.id} aria-pressed={selected.includes(node.name)}
                className="block w-full break-all rounded px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] aria-pressed:text-[var(--brand)]"
                onClick={() => add(node.name)}>
                {path}{selected.includes(node.name) && ' ✓'}
              </button>
            ))}
          </div>
          {!rows.length && tree.isSuccess && <p>输入名称可新建第一个考点</p>}
          {name && !exact && tree.isSuccess && (
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label="新考点的上级分类" className="max-w-full flex-1" value={parent}
                onChange={event => setParent(event.target.value)}>
                <option value="">顶层分类</option>
                {rows.map(({ node, path }) => <option key={node.id} value={node.id}>{path}</option>)}
              </select>
              <button type="button" className="text-[var(--brand)]" onClick={accept}>新建并选用</button>
            </div>
          )}
          {create.error && <p role="alert">{create.error.message}</p>}
        </div>
      )}
    </fieldset>
  );
}
