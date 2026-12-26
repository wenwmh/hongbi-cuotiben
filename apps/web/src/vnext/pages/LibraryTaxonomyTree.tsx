import { useMemo } from 'react';
import { buildTaxonomyChildrenMap } from '../api/figureEligibility';
import type { TaxonomyNode } from '../api/libraryBank';

export type TagScope = 'all' | 'primary' | 'secondary';

interface Props {
  nodes: TaxonomyNode[];
  selectedNodeId: string | null;
  tagScope: TagScope;
  totalCount: number;
  onSelectNode: (nodeId: string | null) => void;
  onChangeScope: (scope: TagScope) => void;
}

const scopes: [TagScope, string][] = [
  ['all', '主+副考点'],
  ['primary', '仅主考点'],
  ['secondary', '仅副考点'],
];

export function LibraryTaxonomyTree({
  nodes,
  selectedNodeId,
  tagScope,
  totalCount,
  onSelectNode,
  onChangeScope,
}: Props) {
  const byParent = useMemo(() => buildTaxonomyChildrenMap(nodes), [nodes]);

  function renderBranch(parentId: string | null, depth: number, visited: Set<string>): React.ReactNode {
    const children = byParent.get(parentId) ?? [];
    return children.map(node => {
      if (visited.has(node.id)) return null;
      const nextVisited = new Set(visited).add(node.id);
      return (
        <li key={node.id}>
          <button
            type="button"
            className="vn-tree-node"
            style={depth > 0 ? { paddingLeft: 10 + depth * 14 } : undefined}
            aria-current={selectedNodeId === node.id ? 'true' : undefined}
            onClick={() => onSelectNode(node.id)}
          >
            <span>{node.name}</span>
            <span className="vn-tree-count">{node.question_count}</span>
          </button>
          {(byParent.get(node.id)?.length ?? 0) > 0 && (
            <ul className="vn-tree">
              {renderBranch(node.id, depth + 1, nextVisited)}
            </ul>
          )}
        </li>
      );
    });
  }

  return (
    <aside className="vn-sidebar" aria-label="考点分类树">
      <h2>考点分类</h2>
      <div className="vn-filter-row" role="group" aria-label="标签筛选维度">
        {scopes.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className="vn-btn"
            aria-pressed={tagScope === key}
            onClick={() => onChangeScope(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <ul className="vn-tree">
        <li>
          <button
            type="button"
            className="vn-tree-node"
            aria-current={selectedNodeId === null ? 'true' : undefined}
            onClick={() => onSelectNode(null)}
          >
            <span>全部考点</span>
            <span className="vn-tree-count">{totalCount}</span>
          </button>
        </li>
        {renderBranch(null, 0, new Set())}
      </ul>
    </aside>
  );
}
