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
  const roots = nodes.filter(n => !n.parent_id);
  const childrenOf = (parentId: string) => nodes.filter(n => n.parent_id === parentId);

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
        {roots.map(root => (
          <li key={root.id}>
            <button
              type="button"
              className="vn-tree-node"
              aria-current={selectedNodeId === root.id ? 'true' : undefined}
              onClick={() => onSelectNode(root.id)}
            >
              <span>{root.name}</span>
              <span className="vn-tree-count">{root.question_count}</span>
            </button>
            {childrenOf(root.id).map(child => (
              <button
                key={child.id}
                type="button"
                className="vn-tree-node vn-tree-child"
                aria-current={selectedNodeId === child.id ? 'true' : undefined}
                onClick={() => onSelectNode(child.id)}
              >
                <span>{child.name}</span>
                <span className="vn-tree-count">{child.question_count}</span>
              </button>
            ))}
          </li>
        ))}
      </ul>
    </aside>
  );
}
