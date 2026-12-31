import type { PaperQuestion } from '@hongbi/schema';

function explicitPageOf(q: PaperQuestion | undefined, pageCount: number): number | null {
  if (!q || pageCount < 1) return null;
  const candidates = [
    q.sourcePage,
    q.diagramSpec?.page,
    q.diagramSpec?.source_page,
    q.diagramSpec?.pageNumber,
  ];
  for (const raw of candidates) {
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isInteger(num) && num >= 1 && num <= pageCount) return num;
  }
  return null;
}

/**
 * Resolve the original paper page for an outline question click.
 * Uses exact `sourcePage` when present; otherwise interpolates monotonically
 * between the nearest known neighboring anchors on multi-page papers.
 */
export function resolveQuestionSourcePage(
  questions: readonly PaperQuestion[],
  targetId: string,
  pageCount: number,
): number | null {
  if (pageCount <= 1 || questions.length === 0) return null;
  const idx = questions.findIndex((q) => q.id === targetId);
  if (idx < 0) return null;
  const direct = explicitPageOf(questions[idx], pageCount);
  if (direct !== null) return direct;

  let prevIdx = -1;
  let prevPage = 1;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const p = explicitPageOf(questions[i], pageCount);
    if (p !== null) {
      prevIdx = i;
      prevPage = p;
      break;
    }
  }
  let nextIdx = questions.length;
  let nextPage = pageCount;
  for (let i = idx + 1; i < questions.length; i += 1) {
    const p = explicitPageOf(questions[i], pageCount);
    if (p !== null) {
      nextIdx = i;
      nextPage = Math.max(prevPage, p);
      break;
    }
  }
  if (prevIdx < 0 && nextIdx >= questions.length) return null;
  if (prevPage === nextPage) return prevPage;
  const ratio = (idx - prevIdx) / Math.max(1, nextIdx - prevIdx);
  return Math.min(pageCount, Math.max(1, Math.round(prevPage + ratio * (nextPage - prevPage))));
}
