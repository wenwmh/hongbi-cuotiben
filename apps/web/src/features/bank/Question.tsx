import { useCreatingTopic } from './taxonomy';
import { TaxonomyPicker } from './TaxonomyPicker';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PoolQuestionView } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { CollapseMotion } from '@/components/ui/motion';
import { MathText } from '@/components/MathText';
import { ModalDialog, Select } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { isQuestionVersionConflictError } from '../papers/paperQuestionDraft';
import { topicsOf, type BankQuestion } from './catalog';
import { patchPoolLists, refreshSharedQuestion } from '../papers/libraryCache';

export function Question({ q, answers = false }: { q: BankQuestion; answers?: boolean }) {
  const deferredStem = q.summary && q.hasFigureSvg && !q.figureImageKey &&
    !q.structuredOptions?.length && !q.parts?.length;
  return (
    <>
      <CompositeQuestionView
        {...q}
        figureKind={deferredStem ? 'none' : q.figureKind}
        questionId={q.id}
        showPartAnswers={answers}
        sideFigure={!q.parts?.length}
        figureImageUrl={q.figureImageKey ? api.poolQuestionFigureUrl(q.id, q.figureImageKey) : null}
      />
      <CollapseMotion open={answers} fade={false}>
        <div className="hb-answer">
          <div>
            <b className="hb-answer-label">答案</b>
            <MathText text={q.answerLatex} emptyFallback={q.parts?.length ? '见各小问' : '暂无参考答案'} />
          </div>
          {q.analysisLatex && (
            <div>
              <b className="hb-answer-label">解析</b>
              <MathText text={q.analysisLatex} />
            </div>
          )}
        </div>
      </CollapseMotion>
    </>
  );
}

export function EditQuestion({
  q,
  close,
  update,
}: {
  q?: PoolQuestionView;
  close: () => void;
  update: (value: PoolQuestionView) => void;
}) {
  const client = useQueryClient();
  const [stem, setStem] = useState(q?.stemLatex ?? '');
  const [kind, setKind] = useState(q?.kind ?? 'written');
  const [points, setPoints] = useState(String(q?.defaultMaxScore ?? 5));
  const [tags, setTags] = useState(q ? topicsOf(q) : []);
  const [subject, setSubject] = useState(q?.subject ?? '');
  const creating = useCreatingTopic();
  const [answer, setAnswer] = useState(q?.answerLatex ?? '');
  const [analysis, setAnalysis] = useState(q?.analysisLatex ?? '');
  const [options, setOptions] = useState(q?.optionsJson?.join('\n') ?? '');
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        ...(!q || kind !== q.kind ? { kind } : {}),
        ...(!q || q.defaultMaxScore !== Number(points) ? { defaultMaxScore: Number(points) } : {}),
        ...(!q || answer !== q.answerLatex ? { answerLatex: answer } : {}),
        ...(!q || analysis !== q.analysisLatex ? { analysisLatex: analysis } : {}),
        stemLatex: stem.trim(),
        ...(!q && subject.trim() ? { subject: subject.trim() } : {}),
        knowledgePoints: tags,
        ...(!q?.structuredOptions?.length && kind === 'choice' && options !== q?.optionsJson?.join('\n')
          ? { optionsJson: options.split('\n').filter(Boolean) }
          : {}),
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
  return (
    <ModalDialog open title={q ? '校题与标签' : '手动录题'} onClose={close} preventClose={creating || save.isPending}>
      <div className="hb-work hb-stack">
        {q && q.usageCount > 0 && (
          <p className="hb-tag hb-warn">
            勘误将同步到引用此题的 {q.usageCount} 个试卷位置。可在原卷校题台创建独立变式。
          </p>
        )}
        <div className="hb-row">
          <Select
            aria-label="题型"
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
          <label>
            分值　
            <input
              className="hb-field w-24"
              type="number"
              min="0"
              step=".01"
              value={points}
              onChange={(e) => setPoints(e.target.value)}
            />
          </label>
        </div>
        <label>
          题干
          <textarea
            rows={4}
            className="hb-field w-full"
            value={stem}
            onChange={(e) => setStem(e.target.value)}
          />
        </label>
        {kind === 'choice' && !q?.structuredOptions?.length && (
          <label>
            选项（每行一项）
            <textarea
              className="hb-field w-full"
              value={options}
              onChange={(e) => setOptions(e.target.value)}
            />
          </label>
        )}
        {!q && <label>学科（可选）
          <input disabled={creating} className="hb-field w-full" maxLength={200} value={subject}
            onChange={event => setSubject(event.target.value)} />
        </label>}
        <TaxonomyPicker key={subject.trim()} subject={subject.trim()} value={tags} onChange={setTags} />
        <label>
          答案
          <textarea className="hb-field w-full" value={answer} onChange={(e) => setAnswer(e.target.value)} />
        </label>
        <label>
          解析
          <textarea
            className="hb-field w-full"
            value={analysis}
            onChange={(e) => setAnalysis(e.target.value)}
          />
        </label>
        {save.error && (
          <p role="alert" className="hb-risk">
            {isQuestionVersionConflictError(save.error)
              ? '题库原题已变更，当前草稿已保留。请复制改动，关闭后重新打开最新题目再核对。'
              : save.error.message}
          </p>
        )}
        <button
          disabled={
            creating || save.isPending || !stem.trim() || !points || !(Number(points) >= 0) || Number(points) > 100000
          }
          className="hb-btn hb-primary"
          onClick={() => save.mutate()}
        >
          保存题目
        </button>
      </div>
    </ModalDialog>
  );
}
