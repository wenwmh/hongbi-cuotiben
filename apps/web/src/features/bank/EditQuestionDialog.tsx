import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PoolQuestionView, QuestionPart } from '@hongbi/schema';
import { Button, Input, ModalDialog, Select, Textarea } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { isQuestionVersionConflictError } from '../papers/paperQuestionDraft';
import { patchPoolLists, refreshSharedQuestion } from '../papers/libraryCache';
import { useCreatingTopic } from './taxonomy';
import { TaxonomyPicker } from './TaxonomyPicker';
import { EditQuestionParts } from './EditQuestionParts';
import { isMissingFigure, officialTopicsOf, suggestedTopicsOf, type BankQuestion } from './catalog';

export function EditQuestion({
  q,
  close,
  update,
}: {
  q?: BankQuestion;
  close: () => void;
  update: (value: PoolQuestionView) => void;
}) {
  const client = useQueryClient();
  const [stem, setStem] = useState(q?.stemLatex ?? '');
  const [kind, setKind] = useState(q?.kind ?? 'written');
  const [points, setPoints] = useState(String(q?.defaultMaxScore ?? 5));
  const [tags, setTags] = useState<string[]>(q ? officialTopicsOf(q) : []);
  const [subject, setSubject] = useState(q?.subject ?? '');
  const [parts, setParts] = useState<QuestionPart[]>(q?.parts ? structuredClone(q.parts) : []);
  const creating = useCreatingTopic();
  const [answer, setAnswer] = useState(q?.answerLatex ?? '');
  const [analysis, setAnalysis] = useState(q?.analysisLatex ?? '');
  const [options, setOptions] = useState(q?.optionsJson?.join('\n') ?? '');

  const aiSuggestions = q ? suggestedTopicsOf(q).filter((name) => !tags.includes(name)) : [];
  const missingFig = q ? isMissingFigure(q) : false;
  const partsDirty = Boolean(q?.parts && JSON.stringify(parts) !== JSON.stringify(q.parts));
  const canVerifyAndSave = Boolean(q && q.poolStatus !== 'verified' && !missingFig);
  const partsValid = parts.every((p) => p.stemLatex.trim() && Number.isFinite(p.maxScore) && p.maxScore >= 0);

  const save = useMutation({
    mutationFn: async (verifyAfterSave: boolean) => {
      const body = {
        ...(!q || kind !== q.kind ? { kind } : {}),
        ...(!q || q.defaultMaxScore !== Number(points) ? { defaultMaxScore: Number(points) } : {}),
        ...(!q || answer !== q.answerLatex ? { answerLatex: answer } : {}),
        ...(!q || analysis !== q.analysisLatex ? { analysisLatex: analysis } : {}),
        ...(partsDirty ? { parts } : {}),
        stemLatex: stem.trim(),
        ...(!q && subject.trim() ? { subject: subject.trim() } : {}),
        knowledgePoints: tags,
        ...(!q?.structuredOptions?.length && kind === 'choice' && options !== q?.optionsJson?.join('\n')
          ? { optionsJson: options.split('\n').filter(Boolean) }
          : {}),
        ...(verifyAfterSave ? { poolStatus: 'verified' as const, answerSource: 'teacher' as const } : {}),
      };
      if (!q) return (await api.createPoolQuestion({ ...body, deduplicate: true })).question;
      if (!q.updatedAt?.trim()) throw new ApiError(412, '缺少题库版本');
      const patch = { ...body, editMode: 'errata' as const, expectedUpdatedAt: q.updatedAt };
      const result = await api.updatePoolQuestion(q.id, patch);
      return 'question' in result ? result.question : result;
    },
    onError: (error) => {
      if (isQuestionVersionConflictError(error)) refreshSharedQuestion(client);
    },
    onSuccess: (row) => {
      patchPoolLists(client, row.id, row);
      refreshSharedQuestion(client);
      update(row);
      close();
    },
  });

  const invalid =
    creating || save.isPending || !stem.trim() || !points || !(Number(points) >= 0) ||
    Number(points) > 100000 || !partsValid;

  return (
    <ModalDialog
      open
      widthClass={parts.length ? 'max-w-3xl' : 'max-w-xl'}
      title={q ? '校题与标签' : '手动录题'}
      onClose={close}
      preventClose={creating || save.isPending}
    >
      <div className="hb-work hb-stack">
        {q && q.usageCount > 0 && (
          <p className="hb-tag hb-warn">
            勘误将同步到引用此题的 {q.usageCount} 个试卷位置。可在原卷校题台创建独立变式。
          </p>
        )}
        {missingFig && (
          <p role="status" className="rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] px-3 py-2 text-[12px] text-[var(--verdict-review)]">
            本题原题配图缺失，保存后请回到题库点击「补绘配图」完成配图再审定入正式库。
          </p>
        )}
        <div className="hb-row">
          <Select
            aria-label="题型"
            size="sm"
            className="w-32"
            value={kind}
            onValueChange={(v) => setKind(v as typeof kind)}
            options={[
              { value: 'choice', label: '选择题' },
              { value: 'fill', label: '填空题' },
              { value: 'written', label: '解答 / 证明' },
              { value: 'boolean', label: '判断题' },
            ]}
          />
          <label className="flex items-center gap-1.5 text-[13px]">
            <span>分值</span>
            <Input
              className="h-8 w-24"
              type="number"
              min="0"
              step=".01"
              value={points}
              onChange={(e) => setPoints(e.target.value)}
            />
          </label>
        </div>
        <label className="block space-y-1 text-[13px]">
          <span>题干</span>
          <Textarea rows={4} value={stem} onChange={(e) => setStem(e.target.value)} />
        </label>
        {kind === 'choice' && !q?.structuredOptions?.length && (
          <label className="block space-y-1 text-[13px]">
            <span>选项（每行一项）</span>
            <Textarea value={options} onChange={(e) => setOptions(e.target.value)} />
          </label>
        )}
        {parts.length > 0 && <EditQuestionParts parts={parts} onChange={setParts} />}
        {!q && (
          <label className="block space-y-1 text-[13px]">
            <span>学科（可选）</span>
            <Input disabled={creating} maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} />
          </label>
        )}
        {aiSuggestions.length > 0 && (
          <div className="space-y-1.5 rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/60 p-2.5 text-[12px]">
            <p className="font-medium text-[var(--ink-secondary)]">AI 建议考点（点击采纳）</p>
            <div className="flex flex-wrap gap-1.5">
              {aiSuggestions.map((label) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => setTags((prev) => (prev.includes(label) ? prev : [...prev, label]))}
                  className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] text-[var(--ink-primary)] hover:border-[var(--brand)] hover:text-[var(--brand-ink)] cursor-pointer"
                >
                  ＋ {label}
                </button>
              ))}
            </div>
          </div>
        )}
        <TaxonomyPicker key={subject.trim()} subject={subject.trim()} value={tags} onChange={setTags} />
        <label className="block space-y-1 text-[13px]">
          <span>{parts.length ? '整题参考答案（可选）' : '答案'}</span>
          <Textarea value={answer} onChange={(e) => setAnswer(e.target.value)} />
        </label>
        <label className="block space-y-1 text-[13px]">
          <span>{parts.length ? '整题解析（可选）' : '解析'}</span>
          <Textarea value={analysis} onChange={(e) => setAnalysis(e.target.value)} />
        </label>
        {save.error && (
          <p role="alert" className="hb-risk text-[12px]">
            {isQuestionVersionConflictError(save.error)
              ? '题库原题已变更，当前草稿已保留。请复制改动，关闭后重新打开最新题目再核对。'
              : save.error.message}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {canVerifyAndSave ? (
            <>
              <Button variant="secondary" disabled={invalid} loading={save.isPending && save.variables === false} onClick={() => save.mutate(false)}>
                保存题目
              </Button>
              <Button variant="primary" disabled={invalid} loading={save.isPending && save.variables === true} onClick={() => save.mutate(true)}>
                保存并审定入正式库
              </Button>
            </>
          ) : (
            <Button variant="primary" disabled={invalid} loading={save.isPending} onClick={() => save.mutate(false)}>
              保存题目
            </Button>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
