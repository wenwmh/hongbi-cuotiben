import { useIsMutating, useQuery } from '@tanstack/react-query';
import type { PoolQuestionView, TaxonomyNode } from '@hongbi/schema';
import { requestJson } from '@/lib/api';
import { taxonomyApi } from '@/lib/taxonomyApi';

export const createTopicKey = ['taxonomy', 'create'];

export function useCreatingTopic() {
  return useIsMutating({ mutationKey: createTopicKey }) > 0;
}

// A paper can contain pool questions from a different subject, including an empty one.
export function useTaxonomySubjects(ids: string[], enabled = true) {
  return useQuery({
    queryKey: ['question-references', 'taxonomy', ids],
    queryFn: async ({ signal }) => {
      const { items } = await requestJson<{ items: PoolQuestionView[] }>('/questions/details', {
        method: 'POST', body: JSON.stringify({ questionIds: ids }), signal,
      });
      if (items.length !== ids.length) throw new Error('部分题目已变更，请刷新后重试');
      return items.map(q => q.subject.trim());
    },
    enabled: enabled && ids.length > 0,
    retry: false,
  });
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
  const ordered = [...nodes].sort((a, b) => {
    const aEmpty = a.subject.trim() === '' ? 1 : 0;
    const bEmpty = b.subject.trim() === '' ? 1 : 0;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    if (a.subject !== b.subject) return a.subject.localeCompare(b.subject, 'zh-CN');
    return 0;
  });
  const children = new Map<string | null, TaxonomyNode[]>();
  const ids = new Set(ordered.map(node => node.id));
  for (const node of ordered) {
    // Keep valid descendants visible even when an invalid legacy parent was skipped.
    const parent = node.parentId && ids.has(node.parentId) ? node.parentId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(node);
    children.set(parent, siblings);
  }
  const subtreeCounts = new Map<string, number>();
  const countSubtree = (node: TaxonomyNode): number => {
    const cached = subtreeCounts.get(node.id);
    if (cached !== undefined) return cached;
    let sum = node.questionCount;
    for (const child of children.get(node.id) ?? []) {
      sum += countSubtree(child);
    }
    subtreeCounts.set(node.id, sum);
    return sum;
  };
  for (const node of ordered) countSubtree(node);

  const rows = [];
  const stack = (children.get(null) ?? []).map(node => ({ node, prefix: '', depth: 0 })).reverse();
  while (stack.length) {
    const { node, prefix, depth } = stack.pop()!;
    const path = prefix + node.name;
    const branch = children.get(node.id) ?? [];
    const subtreeCount = subtreeCounts.get(node.id) ?? node.questionCount;
    rows.push({ node, path, depth, hasChildren: !!branch.length, subtreeCount });
    if (collapsed.has(node.id)) continue;
    for (const child of branch.slice().reverse()) {
      stack.push({ node: child, prefix: path + ' / ', depth: depth + 1 });
    }
  }
  return rows;
}
