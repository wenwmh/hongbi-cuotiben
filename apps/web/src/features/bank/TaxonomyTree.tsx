import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaxonomyNode } from '@hongbi/schema';
import { Button, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { taxonomyApi } from '@/lib/taxonomyApi';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { taxonomyRows, useTaxonomy } from './taxonomy';

export function TaxonomyTree({ selected, select }: { selected: string; select: (id: string) => void }) {
  const tree = useTaxonomy();
  const [editing, setEditing] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const nodes = tree.data ?? [];
  const allRows = taxonomyRows(nodes);
  const hasNonEmpty = allRows.some(row => row.subtreeCount > 0);
  const emptyCount = allRows.filter(row => row.subtreeCount === 0).length;
  const rows = taxonomyRows(nodes, collapsed).filter(
    row => !hasNonEmpty || showEmpty || row.subtreeCount > 0 || row.node.id === selected,
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button className="hb-link" onClick={() => setEditing(true)}>管理考点分类</button>
        {hasNonEmpty && emptyCount > 0 && (
          <button
            type="button"
            className="text-xs text-[var(--ink-muted)] hover:text-[var(--brand)] cursor-pointer"
            onClick={() => setShowEmpty(v => !v)}
          >
            {showEmpty ? '隐藏空考点' : `显示空考点 (${emptyCount})`}
          </button>
        )}
      </div>
      {tree.error && <button className="hb-link" onClick={() => void tree.refetch()}>读取失败，重试</button>}
      {tree.isSuccess && !nodes.length && (
        <p className="mt-2 text-xs text-[var(--ink-muted)]">暂无正式考点，可点上方「管理考点分类」人工创建。</p>
      )}
      {rows.map(({ node, depth, hasChildren, subtreeCount }, index) => (
        <div key={node.id}>
          {(index === 0 || node.subject !== rows[index - 1].node.subject) && (
            <p className="mt-2 text-xs font-medium text-[var(--ink-muted)]">{node.subject || '未分学科'}</p>
          )}
          <div className="flex items-center" style={{ paddingLeft: Math.min(depth, 4) * 10 }}>
            {hasChildren && (
              <button aria-expanded={!collapsed.has(node.id)} aria-label={'展开或收起 ' + node.name}
                onClick={() => {
                  const next = new Set(collapsed);
                  if (next.has(node.id)) next.delete(node.id);
                  else next.add(node.id);
                  setCollapsed(next);
                }}>
                {collapsed.has(node.id) ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
              </button>
            )}
            <button className="hb-option min-w-0 flex-1 break-all" aria-pressed={selected === node.id}
              onClick={() => select(node.id)}>
              {node.name}
              <span title={hasChildren ? '该分类及下级关联题数' : '直接标记此考点的题数'}>
                {node.questionCount || subtreeCount}
              </span>
            </button>
          </div>
        </div>
      ))}
      {editing && <TaxonomyManager nodes={nodes} initialId={selected}
        onRemoved={id => { if (selected === id) select(''); }} close={() => setEditing(false)} />}
    </>
  );
}

function TaxonomyManager({ nodes, initialId, onRemoved, close }: {
  nodes: TaxonomyNode[];
  initialId: string;
  onRemoved: (id: string) => void;
  close: () => void;
}) {
  const client = useQueryClient();
  const [selectedId, setId] = useState(() => nodes.find(node => node.id === initialId)?.id ?? '');
  const current = nodes.find(node => node.id === selectedId);
  const id = current?.id ?? '';
  const removed = !!selectedId && !current;
  const [subject, setSubject] = useState(current?.subject ?? nodes[0]?.subject ?? '');
  const [name, setName] = useState(current?.name ?? '');
  const [parent, setParent] = useState(current?.parentId ?? '');
  const [order, setOrder] = useState(current?.sortOrder ?? 0);
  const [confirming, setConfirming] = useState(false);
  const rows = taxonomyRows(nodes);
  const emptyLeaves = rows.filter(r => !r.hasChildren && r.node.questionCount === 0);
  const parents = taxonomyRows(nodes, new Set([id]))
    .filter(({ node }) => node.subject === subject.trim() && node.id !== id);
  function choose(node?: TaxonomyNode) {
    setId(node?.id ?? '');
    setSubject(node?.subject ?? subject);
    setName(node?.name ?? '');
    setParent(node?.parentId ?? '');
    setOrder(node?.sortOrder ?? 0);
    setConfirming(false);
    save.reset();
    prune.reset();
  }
  const prune = useMutation({
    mutationFn: () => taxonomyApi.prune(),
    onSuccess: () => {
      if (selectedId && emptyLeaves.some(r => r.node.id === selectedId)) {
        onRemoved(selectedId);
        setId('');
      }
      refreshSharedQuestion(client);
    },
  });
  const save = useMutation({
    mutationFn: async (remove: boolean) => {
      if (removed) throw new Error('考点已删除，请重新选择');
      if (remove) {
        await taxonomyApi.remove(id);
        onRemoved(id);
      } else {
        const change = { name: name.trim(), parentId: parent || null, sortOrder: order };
        if (id) await taxonomyApi.update(id, change);
        else await taxonomyApi.create({ ...change, subject: subject.trim() });
      }
    },
    onSuccess: () => { refreshSharedQuestion(client); close(); },
  });
  const busy = save.isPending || prune.isPending;
  return (
    <ModalDialog open title="管理考点分类" onClose={close} preventClose={busy}>
      <fieldset className="grid min-w-0 gap-3 text-sm" disabled={busy}>
        <p className="text-xs text-[var(--ink-secondary)]">
          正式考点树由老师人工维护；AI 提取的未匹配标签仅作为题目候选建议，不会自动写入此处。
        </p>
        <Select
          aria-label="选择要修改的考点"
          size="sm"
          className="w-full"
          value={id}
          onValueChange={(nextId) => choose(nodes.find((node) => node.id === nextId))}
          options={[
            { value: '', label: '＋ 新建分类或考点' },
            ...rows.map(({ node, path }) => ({
              value: node.id,
              label: `${node.subject || '未分学科'} · ${path}（${node.questionCount}）`,
            })),
          ]}
        />
        {removed && (
          <Button variant="secondary" onClick={() => choose()}>考点已删除，切换到新建</Button>
        )}
        <label>学科
          <Input disabled={!!id} maxLength={200} value={subject} placeholder="如：数学"
            onChange={event => { setSubject(event.target.value); setParent(''); }} />
        </label>
        <label>分类或考点名称
          <Input value={name} maxLength={200} onChange={event => setName(event.target.value)} />
        </label>
        <div className="space-y-1">
          <span className="block text-[12px] font-medium text-[var(--ink-secondary)]">上级分类</span>
          <Select
            aria-label="上级分类"
            size="sm"
            className="w-full"
            value={parent}
            onValueChange={setParent}
            options={[
              { value: '', label: '顶层分类' },
              ...parents.map(({ node, path }) => ({ value: node.id, label: path })),
            ]}
          />
        </div>
        <label>排序（数字小的在前）
          <Input type="number" value={order} onChange={event => setOrder(Number(event.target.value))} />
        </label>
        {current && <p className="text-xs text-[var(--ink-muted)]">改名或删除将同步到直接关联的 {current.questionCount} 道题。</p>}
        {(save.error || prune.error) && <p role="alert" className="text-xs text-[var(--verdict-wrong)]">{(save.error ?? prune.error)?.message}</p>}
        {prune.data && <p role="status" className="text-xs text-[var(--verdict-correct)]">已清理 {prune.data.deleted} 个无题空考点。</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-2">
            {confirming && current ? (
              <>
                <Button variant="secondary" onClick={() => setConfirming(false)}>取消</Button>
                <Button onClick={() => save.mutate(true)}>确认删除「{current?.name}」</Button>
              </>
            ) : (
              <>
                <Button disabled={removed || !name.trim() || !Number.isInteger(order)} onClick={() => save.mutate(false)}>
                  {id ? '保存修改' : '新建'}
                </Button>
                {current && <Button variant="secondary" onClick={() => { choose(); setParent(id); }}>新建下级</Button>}
                {current && <Button variant="secondary" onClick={() => setConfirming(true)}>删除</Button>}
              </>
            )}
          </div>
          {emptyLeaves.length > 0 && !confirming && (
            <Button variant="ghost" onClick={() => prune.mutate()}>
              清理无题空考点 ({emptyLeaves.length})
            </Button>
          )}
        </div>
      </fieldset>
    </ModalDialog>
  );
}
