import { BookCopy, Lightbulb, Link2, Maximize2, Printer, X } from 'lucide-react';
import { formatDateTime } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Badge, Button } from '@/components/ui/primitives';
import { MistakeHintChatModal } from './MistakeHintChatModal';

import type { MistakeDetail } from './useMistakeDetail';

export function MistakeActions({ detail }: { detail: MistakeDetail }) {
  const {
    onOpenPrintWorksheet, mistake, hintChatOpen, setHintChatOpen, hintTurns, hintInput,
    setHintInput, hintImages, setHintImages, hintPending, similarLock, candidates, setCandidates,
    abortActiveHint, patchMetaMutation, matchPaperMutation, guidanceCount, latestTutorTurn,
    isSolvedInHint, requestNextHint, handleAddHintImageFiles, submitHintAttempt, openHintChat,
    closeHintChat, resetHintChat, applyHintStepsToNote, similarMutation,
  } = detail;
  return (
    <>
      {/* 5. 备课与讲评动作栏（组入练习卷打印 / 查相似题 / 生成变式 / AI 讲评启发思路） */}
      <section className="no-print p-5 space-y-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="brand"
            className="max-sm:min-h-[40px]"
            onClick={onOpenPrintWorksheet}
          >
            <Printer className="h-3.5 w-3.5" />
            组入练习卷打印
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            loading={matchPaperMutation.isPending}
            onClick={() => matchPaperMutation.mutate()}
          >
            <Lightbulb className="h-3.5 w-3.5 text-[var(--brand)]" />
            查相似题库原题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            loading={similarMutation.isPending || similarLock.locked}
            disabled={similarMutation.isPending || similarLock.locked}
            onClick={() => similarLock.trigger(() => similarMutation.mutate())}
          >
            <BookCopy className="h-3.5 w-3.5 text-[var(--brand)]" />
            生成同型变式题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={openHintChat}
          >
            <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" />
            {hintTurns.length === 0 ? 'AI 讲评启发思路' : `继续讲评启发（${hintTurns.length} 条）`}
          </Button>
        </div>

        {/* 题库相似原题候选（无框套框，清爽细线分隔） */}
        {candidates && (
          <div className="border-t border-[var(--border-default)] pt-3.5 text-xs space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--brand-ink)]">
                题库相似原题候选（共 {candidates.length} 题）
              </span>
              <button
                type="button"
                aria-label="收起相似原题候选"
                onClick={() => setCandidates(null)}
                className="rounded-[4px] p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {candidates.length === 0 ? (
              <p className="text-[var(--ink-muted)]">题库中暂无高度相似的原题。</p>
            ) : (
              <ul className="divide-y divide-[var(--border-default)]">
                {candidates.map((item, idx) => (
                  <li key={item.id} className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-data font-bold text-[var(--ink-primary)]">
                          第 {item.no} 题
                        </span>
                        <Badge tone="info">相似 #{idx + 1}</Badge>
                      </div>
                      <div className="line-clamp-3 text-[var(--ink-primary)]">
                        <MathText text={item.stemLatex} />
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0 max-sm:min-h-[40px]"
                      disabled={mistake.paperQuestionId === item.id}
                      loading={patchMetaMutation.isPending}
                      onClick={() => patchMetaMutation.mutate({ paperQuestionId: item.id })}
                    >
                      <Link2 className="h-3 w-3" />
                      {mistake.paperQuestionId === item.id ? '已绑定' : '归并绑定'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {hintTurns.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3 text-xs">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-[var(--verdict-review)]">AI 讲评启发进行中</span>
                <Badge tone="info">{hintTurns.length} 条对话</Badge>
              </div>
              {latestTutorTurn && (
                <div className="line-clamp-1 text-[11px] text-[var(--ink-secondary)]">
                  <MathText text={latestTutorTurn.text} />
                </div>
              )}
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => setHintChatOpen(true)}
            >
              <Maximize2 className="h-3.5 w-3.5" />
              全屏继续互动
            </Button>
          </div>
        )}

        <MistakeHintChatModal
          open={hintChatOpen}
          onClose={closeHintChat}
          mistake={mistake}
          turns={hintTurns}
          input={hintInput}
          onInputChange={setHintInput}
          images={hintImages}
          onAddImageFiles={handleAddHintImageFiles}
          onRemoveImage={(id) => setHintImages((prev) => prev.filter((img) => img.id !== id))}
          pending={hintPending}
          guidanceCount={guidanceCount}
          isSolved={isSolvedInHint}
          latestNextPrompt={latestTutorTurn?.nextPrompt ?? ''}
          onRequestHint={requestNextHint}
          onSubmitAttempt={submitHintAttempt}
          onStop={abortActiveHint}
          onReset={resetHintChat}
          onApplyToCorrection={applyHintStepsToNote}
        />

        {(mistake.similarItems?.length ?? 0) > 0 && (
          <div className="border-t border-[var(--border-default)] pt-3.5 space-y-3">
            <p className="text-xs font-semibold text-[var(--brand-ink)]">
              同型变式练习（{mistake.similarItems.length} 道）
            </p>
            <ol className="divide-y divide-[var(--border-default)]">
              {mistake.similarItems.map((sim, idx) => (
                <li key={`${sim.createdAt}-${idx}`} className="py-3 first:pt-0 last:pb-0 text-xs space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                    <span className="font-semibold text-[var(--ink-primary)]">变式题 {idx + 1}</span>
                    <span className="font-mono-data">{formatDateTime(sim.createdAt)}</span>
                  </div>
                  <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
                    <MathText text={sim.stemLatex} />
                  </div>
                  {sim.answerLatex && (
                    <details className="border-l-2 border-[var(--verdict-correct-border)] pl-3 py-0.5">
                      <summary className="cursor-pointer font-medium text-[var(--verdict-correct)]">
                        查看参考答案与解析
                      </summary>
                      <div className="mt-1.5 space-y-1">
                        <p>
                          <strong>答案：</strong>
                          <MathText text={sim.answerLatex} />
                        </p>
                        {sim.analysisLatex && (
                          <p>
                            <strong>解析：</strong>
                            <MathText text={sim.analysisLatex} />
                          </p>
                        )}
                      </div>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>
    </>
  );
}
