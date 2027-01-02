import { useState } from 'react';
import { MathText } from '@/components/MathText';
import { Button } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { classifyObjectiveQuestion, shouldDeferAnswerSlice } from './CompactReviewEvidence';

export function SpeedGraderEvidence({ item, pages }: { item: EnrichedSubmissionResult; pages: number }) {
  const [page, setPage] = useState<number | null>(null);
  const [broken, setBroken] = useState(false);
  const objective = classifyObjectiveQuestion(item);
  const choice = objective.isChoice && shouldDeferAnswerSlice(item, objective);
  const slice = item.answerSliceKey || item.answerRegions?.length;
  const answer = item.selectedOption || item.studentAnswerLatex || item.studentSteps?.join('\n');
  const reference = item.paperQuestion?.answerLatex || item.draftQuestion?.answerLatex;
  const firstPage = Math.min(pages, Math.max(1, item.answerRegions?.[0]?.page || item.page || 1));
  return (
    <section className="min-w-0 overflow-auto bg-[var(--bg-surface)] p-4 sm:p-6" aria-label="本题作答证据">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-semibold">{page ? '原卷第 ' + page + ' 页' : '学生作答'}</span>
        {pages > 0 && (
          <div className="flex gap-1">
            {page && (
              <>
                <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
                <Button size="sm" disabled={page === pages} onClick={() => setPage(page + 1)}>下一页</Button>
              </>
            )}
            <Button size="sm" onClick={() => setPage(page ? null : firstPage)}>
              {page ? '返回作答' : '对照原卷整页'}
            </Button>
          </div>
        )}
      </div>
      {page ? (
        <img key={page} className="w-full" src={api.submissionPageUrl(item.submissionId, page, 'full')} alt={`原卷第 ${page} 页`} />
      ) : (
        <div className="space-y-5">
          {choice && <div className="font-serif text-6xl font-semibold text-[var(--brand)]"><MathText text={answer || '未作答'} /></div>}
          {slice && !broken && (
            <img
              className="w-full object-contain"
              alt="原卷作答切片"
              onError={() => setBroken(true)}
              src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
            />
          )}
          {broken && <p role="alert">切片加载失败，请对照原卷整页</p>}
          {!choice && <div className="text-xl"><MathText text={answer || (slice ? '' : '暂无作答记录')} /></div>}
          {reference && <div className="border-t border-[var(--border-default)] pt-4 text-sm">参考答案　<MathText text={reference} /></div>}
        </div>
      )}
    </section>
  );
}
