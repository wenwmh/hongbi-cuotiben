import { useIsMutating, useQuery } from '@tanstack/react-query';
import type { TaxonomyNode } from '@hongbi/schema';
import { taxonomyApi } from '@/lib/taxonomyApi';

export const createTopicKey = ['taxonomy', 'create'];

export function useCreatingTopic() {
  return useIsMutating({ mutationKey: createTopicKey }) > 0;
}

export function useTaxonomy(subject?: string, enabled = true) {
  return useQuery({
    queryKey: ['taxonomy', subject],
    queryFn: ({ signal }) => taxonomyApi.list(subject, signal),
    enabled,
    retry: false,
  });
}

export function taxonomyRows(nodes: TaxonomyNode[], collapsed = new Set<string>()) {
  const children = new Map<string | null, TaxonomyNode[]>();
  for (const node of nodes) {
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  const rows = [];
  const stack = (children.get(null) ?? []).map(node => ({ node, prefix: '', depth: 0 })).reverse();
  while (stack.length) {
    const { node, prefix, depth } = stack.pop()!;
    const path = prefix + node.name;
    const branch = children.get(node.id) ?? [];
    rows.push({ node, path, depth, hasChildren: !!branch.length });
    if (collapsed.has(node.id)) continue;
    for (const child of branch.slice().reverse()) {
      stack.push({ node: child, prefix: path + ' / ', depth: depth + 1 });
    }
  }
  return rows;
}
