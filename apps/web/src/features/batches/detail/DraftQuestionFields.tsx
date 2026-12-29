import { Trash2, Plus } from 'lucide-react';
import type { PaperQuestion } from '@hongbi/schema';
import { QUESTION_KIND_LABEL } from '@/lib/format';
import { Button, Input, Select, Textarea } from '@/components/ui/primitives';
import { DraftScoringSteps } from './DraftScoringSteps';
import type { useDraftStandard } from './useDraftStandard';

export function DraftQuestionFields({ draft, qIdx }: {
  draft: ReturnType<typeof useDraftStandard>;
  qIdx: number;
}) {
  const { draftQuestions, setDraftQuestions, draftFieldErrors, clearDraftFieldError } = draft;
  const q = draftQuestions[qIdx];
  const noKey = `${q.localKey}:no`;
  const maxKey = `${q.localKey}:maxScore`;
  const noErr = draftFieldErrors[noKey];
  const maxErr = draftFieldErrors[maxKey];
  return (
    <div
      className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={`draft-q-${q.localKey}-no`}
          aria-label={`草稿题 ${qIdx + 1} 题号`}
          aria-invalid={Boolean(noErr) || undefined}
          value={q.no}
          onChange={(e) => {
            setDraftQuestions((prev) =>
              prev.map((item, i) => (i === qIdx ? { ...item, no: e.target.value } : item)),
            );
            clearDraftFieldError(noKey);
          }}
          placeholder="题号"
          className="h-7 max-sm:h-9 w-24 font-mono-data sm:text-xs max-sm:text-[16px]"
        />
        <div className="w-28">
          <Select
            aria-label={`草稿题 ${qIdx + 1} 题型`}
            size="sm"
            value={q.kind}
            onChange={(e) =>
              setDraftQuestions((prev) =>
                prev.map((item, i) =>
                  i === qIdx ? { ...item, kind: e.target.value as PaperQuestion['kind'] } : item,
                ),
              )
            }
          >
            {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
              ([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ),
            )}
          </Select>
        </div>
        <div className="flex items-center gap-1">
          <Input
            id={`draft-q-${q.localKey}-maxScore`}
            aria-label={`草稿题 ${qIdx + 1} 满分`}
            aria-invalid={Boolean(maxErr) || undefined}
            type="number"
            min="0"
            step="0.5"
            value={q.maxScoreText}
            onChange={(e) => {
              setDraftQuestions((prev) =>
                prev.map((item, i) =>
                  i === qIdx ? { ...item, maxScoreText: e.target.value } : item,
                ),
              );
              clearDraftFieldError(maxKey);
            }}
            className="h-7 max-sm:h-9 w-20 text-right font-mono-data sm:text-xs max-sm:text-[16px]"
          />
          <span className="text-xs text-[var(--ink-muted)]">分</span>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() =>
              setDraftQuestions((prev) =>
                prev.map((item, i) => {
                  if (i !== qIdx) return item;
                  const used = new Set(item.rubric.map((rr) => rr.id));
                  let seq = item.rubric.length + 1;
                  let nextId = `r-${seq}`;
                  while (used.has(nextId)) {
                    seq += 1;
                    nextId = `r-${seq}`;
                  }
                  return {
                    ...item,
                    rubric: [
                      ...item.rubric,
                      {
                        id: nextId,
                        step: '',
                        pointsText: '2',
                        rule: '',
                      },
                    ],
                  };
                }),
              )
            }
          >
            <Plus className="h-3 w-3" />
            采分点
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`删除草稿题 ${qIdx + 1}`}
            disabled={draftQuestions.length <= 1}
            onClick={() =>
              setDraftQuestions((prev) => prev.filter((_, i) => i !== qIdx))
            }
            className="h-7 px-1.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {(noErr || maxErr) && (
        <div className="space-y-0.5">
          {noErr && (
            <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
              {noErr}
            </p>
          )}
          {maxErr && (
            <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
              {maxErr}
            </p>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <Textarea
          aria-label={`草稿题 ${qIdx + 1} 题干`}
          rows={2}
          value={q.stemLatex}
          onChange={(e) =>
            setDraftQuestions((prev) =>
              prev.map((item, i) =>
                i === qIdx ? { ...item, stemLatex: e.target.value } : item,
              ),
            )
          }
          placeholder="题干（可选）"
          className="bg-white sm:text-xs max-sm:text-[16px]"
        />
        <Textarea
          aria-label={`草稿题 ${qIdx + 1} 标准答案`}
          rows={2}
          value={q.answerLatex}
          onChange={(e) =>
            setDraftQuestions((prev) =>
              prev.map((item, i) =>
                i === qIdx ? { ...item, answerLatex: e.target.value } : item,
              ),
            )
          }
          placeholder="标准答案"
          className="bg-white sm:text-xs max-sm:text-[16px]"
        />
      </div>
      <Textarea
        aria-label={`草稿题 ${qIdx + 1} 解析`}
        rows={2}
        value={q.analysisLatex}
        onChange={(e) =>
          setDraftQuestions((prev) =>
            prev.map((item, i) =>
              i === qIdx ? { ...item, analysisLatex: e.target.value } : item,
            ),
          )
        }
        placeholder="标准解析（可选）"
        className="bg-white text-xs"
      />
      <DraftScoringSteps draft={draft} qIdx={qIdx} />
    </div>
  );
}
