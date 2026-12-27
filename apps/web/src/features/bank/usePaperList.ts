import { useMemo } from 'react';
import type { Paper } from '@hongbi/schema';

export function usePaperList(rows: Paper[] | undefined, sourceFilter: 'all' | 'library' | 'draft') {
  const papers = useMemo(
    () => [...(rows ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [rows],
  );
  const draftPapersCount = useMemo(
    () => papers.filter((p) => p.sourceKind === 'draft').length,
    [papers],
  );
  const visiblePapers = useMemo(() => {
    if (draftPapersCount === 0 || sourceFilter === 'all') return papers;
    return papers.filter((p) =>
      sourceFilter === 'draft' ? p.sourceKind === 'draft' : p.sourceKind !== 'draft',
    );
  }, [papers, draftPapersCount, sourceFilter]);
  return { papers, draftPapersCount, visiblePapers };
}
