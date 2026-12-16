import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, FileCode2, Trash2 } from 'lucide-react';
import {
  scalePartScores,
  type FigureKind,
  type PaperQuestion,
  type QuestionPart,
} from '@hongbi/schema';
import { api, type AssemblePaperResponse } from '@/lib/api';
import { formatScore, getQuestionKindLabel } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { formatMathSummaryText } from './MathText';
import { Badge, Button, DialogActionBar, Field, Input, ModalDialog } from './ui/primitives';

export interface AssembleCandidateItem {
  questionId: string;
  title?: string;
  stemLatex: string;
  kind?: PaperQuestion['kind'];
  defaultMaxScore: number;
  parts?: QuestionPart[];
  figureKind?: FigureKind;
}

interface AssembleDraftRow extends AssembleCandidateItem {
  no: string;
  maxScoreText: string;
}

export interface AssemblePaperModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly AssembleCandidateItem[];
  defaultTitle?: string;
  defaultSubject?: string;
  onAssembled: (res: AssemblePaperResponse) => void;
}

export function AssemblePaperModal({
  open,
  onOpenChange,
  items,
  defaultTitle = '',
  defaultSubject = '',
  onAssembled,
}: AssemblePaperModalProps) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(defaultTitle);
  const [subject, setSubject] = useState(defaultSubject);
  const [rows, setRows] = useState<AssembleDraftRow[]>([]);
  const submitLock = useSubmitLock();
  const [titleError, setTitleError] = useState<string>();
  const [formError, setFormError] = useState<string>();

  const itemsSig = items.map((it) => it.questionId).join('|');

  useEffect(() => {
    if (!open) return;
    setTitle(defaultTitle);
    setSubject(defaultSubject);
    setTitleError(undefined);
    setFormError(undefined);
    setRows(
      items.map((item, idx) => ({
        ...item,
        no: String(idx + 1),
        maxScoreText: String(item.defaultMaxScore >= 0 ? item.defaultMaxScore : 5),
      })),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, itemsSig, defaultTitle, defaultSubject]);

  const totalScore = useMemo(() => {
    const sum = rows.reduce((acc, r) => {
      const n = Number(r.maxScoreText);
      return acc + (Number.isFinite(n) && n >= 0 ? n : 0);
    }, 0);
    return Math.round(sum * 100) / 100;
  }, [rows]);

  const assembleMutation = useMutation({
    mutationFn: async () => {
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        setTitleError('请填写新试卷名称');
        throw new Error('请填写新试卷名称');
      }
      if (rows.length === 0) {
        throw new Error('请至少保留 1 道题目用于组卷');
      }
      const payloadItems = rows.map((row, idx) => {
        const no = row.no.trim() || String(idx + 1);
        const maxScore = Number(row.maxScoreText);
        if (!Number.isFinite(maxScore) || maxScore < 0) {
          throw new Error(`第 ${no} 题分值必须为非负数字`);
        }
        const roundedScore = Math.round(maxScore * 100) / 100;
        const partScoresOverride =
          row.parts && row.parts.length > 0 && Math.abs(roundedScore - row.defaultMaxScore) > 1e-6
            ? scalePartScores(row.parts, roundedScore)
            : undefined;
        return {
          questionId: row.questionId,
          no,
          maxScore: roundedScore,
          ...(partScoresOverride ? { partScoresOverride } : {}),
        };
      });
      return api.assemblePaper({
        title: trimmedTitle,
        subject: subject.trim(),
        items: payloadItems,
      });
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
      void queryClient.invalidateQueries({ queryKey: ['question-references'] });
      onOpenChange(false);
      onAssembled(res);
    },
    onError: (err) => {
      setFormError((err as Error).message || '组卷失败，请稍后重试');
    },
    onSettled: submitLock.release,
  });

  const moveRow = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    setRows((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next.map((item, idx) => ({
        ...item,
        no: /^\d+$/.test(item.no.trim()) ? String(idx + 1) : item.no,
      }));
    });
  };

  return (
    <ModalDialog
      open={open}
      preventClose={assembleMutation.isPending}
      onOpenChange={(next) => {
        if (!next && assembleMutation.isPending) return;
        onOpenChange(next);
      }}
      title={`组卷（${rows.length} 题 · 合计 ${formatScore(totalScore)} 分）`}
      description="可调整题目顺序、题号和分值，调整仅对这份试卷生效。"
      widthClass="max-w-2xl"
      footer={
        <DialogActionBar error={formError}>
          <Button
            variant="secondary"
            disabled={assembleMutation.isPending}
            className="max-sm:min-h-[40px]"
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="assemble-paper-form"
            variant="brand"
            disabled={rows.length === 0}
            loading={assembleMutation.isPending}
            className="max-sm:min-h-[40px]"
          >
            <FileCode2 className="h-3.5 w-3.5" />
            生成标准试卷
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="assemble-paper-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (assembleMutation.isPending) return;
          setFormError(undefined);
          if (!title.trim()) {
            setTitleError('请填写新试卷名称');
            window.setTimeout(() => document.getElementById('assemble-paper-title')?.focus(), 0);
            return;
          }
          setTitleError(undefined);
          submitLock.trigger(() => assembleMutation.mutate());
        }}
        className="space-y-4"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <Field id="assemble-paper-title" label="新试卷名称" required error={titleError}>
              <Input
                value={title}
                disabled={assembleMutation.isPending}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (titleError) setTitleError(undefined);
                }}
                placeholder="如：八年级数学高频错题巩固卷（一）"
                className="max-sm:min-h-[40px] max-sm:text-[16px]"
              />
            </Field>
          </div>
          <div>
            <Field id="assemble-paper-subject" label="学科（可选）">
              <Input
                value={subject}
                disabled={assembleMutation.isPending}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="数学 / 物理"
                className="max-sm:min-h-[40px] max-sm:text-[16px]"
              />
            </Field>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">已选题目清单（支持调序与独立调分）</span>
            <span className="font-mono-data font-semibold text-[var(--brand-ink)]">
              共 {rows.length} 题 · {formatScore(totalScore)} 分
            </span>
          </div>

          <ul className="max-h-72 overflow-y-auto divide-y divide-[var(--border-default)] rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
            {rows.map((row, idx) => (
              <li
                key={row.questionId}
                className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-xs"
              >
                <Input
                  aria-label={`第 ${idx + 1} 项题号`}
                  value={row.no}
                  disabled={assembleMutation.isPending}
                  onChange={(e) =>
                    setRows((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, no: e.target.value } : item)),
                    )
                  }
                  className="h-7 w-14 shrink-0 px-1.5 text-center font-mono-data text-xs max-sm:min-h-[40px] max-sm:text-[16px]"
                />
                <div className="min-w-0 max-sm:order-first max-sm:w-full sm:flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 max-sm:block max-sm:leading-5 max-sm:[&>*:not(:last-child)]:mr-1.5">
                    {row.kind && <Badge tone="neutral">{getQuestionKindLabel(row.kind)}</Badge>}
                    {row.parts && row.parts.length > 0 && (
                      <Badge tone="info">{row.parts.length} 小问</Badge>
                    )}
                    <span className="font-medium text-[var(--ink-primary)] max-sm:text-sm max-sm:[overflow-wrap:anywhere] sm:truncate">
                      {row.title || formatMathSummaryText(row.stemLatex)}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
                  <Input
                    aria-label={`第 ${row.no || idx + 1} 题分值`}
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.5"
                    value={row.maxScoreText}
                    disabled={assembleMutation.isPending}
                    onChange={(e) =>
                      setRows((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, maxScoreText: e.target.value } : item,
                        ),
                      )
                    }
                    className="h-7 w-20 px-2 text-right font-mono-data text-xs [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none max-sm:min-h-[40px] max-sm:text-[16px]"
                  />
                  <span className="text-[11px] text-[var(--ink-muted)]">分</span>
                  <button
                    type="button"
                    aria-label={`上移第 ${row.no || idx + 1} 题`}
                    disabled={idx === 0 || assembleMutation.isPending}
                    onClick={() => moveRow(idx, -1)}
                    className="inline-flex h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`下移第 ${row.no || idx + 1} 题`}
                    disabled={idx === rows.length - 1 || assembleMutation.isPending}
                    onClick={() => moveRow(idx, 1)}
                    className="inline-flex h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`移出第 ${row.no} 题`}
                    disabled={rows.length <= 1 || assembleMutation.isPending}
                    onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
                    className="inline-flex h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] disabled:opacity-30 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </form>
    </ModalDialog>
  );
}
