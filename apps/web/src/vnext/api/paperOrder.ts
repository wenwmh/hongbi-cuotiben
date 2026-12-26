import type { Workspace } from './assessment';

type Leaf = Workspace['leaves'][number];

// Equal positions are subquestions. The server preserves their authored order.
export function paperOrder(data: Workspace) {
  return [...data.leaves].sort((a, b) => a.order_index - b.order_index);
}

export function paperLabel(leaf: Leaf) {
  return [`第 ${leaf.order_index} 题`, leaf.display_no, leaf.part_label].filter(Boolean).join(' · ');
}
