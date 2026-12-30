import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaxonomyNode } from '@hongbi/schema';
import { Button, Input, ModalDialog } from '@/components/ui/primitives';
import { taxonomyApi } from '@/lib/taxonomyApi';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { taxonomyRows, useTaxonomy } from './taxonomy';

export function TaxonomyTree({ selected, select }: { selected: string; select: (id: string) => void }) {
  const tree = useTaxonomy();
  const [editing, setEditing] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const nodes = tree.data ?? [];
  const rows = taxonomyRows(nodes, collapsed);
  return (
    <>
      <button className="hb-link" onClick={() => setEditing(true)}>管理考点分类</button>
      {tree.error && <button className="hb-link" onClick={() => void tree.refetch()}>读取失败，重试</button>}
      {rows.map(({ node, depth, hasChildren }, index) => (
        <div key={node.id}>
          {(index === 0 || node.subject !== rows[index - 1].node.subject) && (
            <p className="mt-2 text-xs text-[var(--ink-muted)]">{node.subject || '未分学科'}</p>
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
              <span title="直接标记此考点的题数">{node.questionCount}</span>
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
  }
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
  return (
    <ModalDialog open title="管理考点分类" onClose={close} preventClose={save.isPending}>
      <fieldset className="grid min-w-0 gap-3 text-sm" disabled={save.isPending}>
        <select className="hb-field w-full" aria-label="选择要修改的考点" value={id}
          onChange={event => choose(nodes.find(node => node.id === event.target.value))}>
          <option value="">＋ 新建分类或考点</option>
          {rows.map(({ node, path }) => (
            <option key={node.id} value={node.id}>{node.subject || '未分学科'} · {path}</option>
          ))}
        </select>
        {removed && (
          <Button variant="secondary" onClick={() => choose()}>考点已删除，切换到新建</Button>
        )}
        <label>学科
          <Input disabled={!!id} maxLength={200} value={subject} placeholder="可留空"
            onChange={event => { setSubject(event.target.value); setParent(''); }} />
        </label>
        <label>分类或考点名称
          <Input value={name} maxLength={200} onChange={event => setName(event.target.value)} />
        </label>
        <label>上级分类
          <select className="hb-field block w-full" value={parent} onChange={event => setParent(event.target.value)}>
            <option value="">顶层分类</option>
            {parents.map(({ node, path }) => <option key={node.id} value={node.id}>{path}</option>)}
          </select>
        </label>
        <label>排序（数字小的在前）
          <Input type="number" value={order} onChange={event => setOrder(Number(event.target.value))} />
        </label>
        {current && <p>改名或删除将同步到直接关联的 {current.questionCount} 道题。</p>}
        {save.error && <p role="alert">{save.error.message}</p>}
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
      </fieldset>
    </ModalDialog>
  );
}
