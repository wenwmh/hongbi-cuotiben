import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchTaxonomyInput, PoolQuestionView } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { requestJson } from '@/lib/api';
import { taxonomyApi } from '@/lib/taxonomyApi';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { TaxonomyPicker } from './TaxonomyPicker';
import { useCreatingTopic, useTaxonomy } from './taxonomy';

type Target = { id: string | null; subject?: string };

export function BatchTaxonomy({ questions, beforeOpen, done }: {
  questions: Target[];
  beforeOpen?: (open: () => void) => void;
  done?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const ids = [...new Set(questions.flatMap(q => q.id ? [q.id] : []))];
  if (questions.length === 0) return null;
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => beforeOpen ? beforeOpen(show) : show()}>
        批量设置考点
      </Button>
      {open && <BatchDialog ids={ids} questions={questions} close={() => setOpen(false)} done={done} />}
    </>
  );
}

function BatchDialog({ ids, questions, close, done }: {
  ids: string[];
  questions: Target[];
  close: () => void;
  done?: () => void;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const [tags, setTags] = useState<string[]>([]);
  const [mode, setMode] = useState<BatchTaxonomyInput['mode']>('append');
  const creating = useCreatingTopic();
  const valid = ids.length <= 200 && questions.every(q => !!q.id);
  // Paper subjects can be edited independently of the underlying pool items.
  const needDetails = questions.some(q => q.subject === undefined);
  const details = useQuery({
    queryKey: ['question-references', 'taxonomy', ids],
    queryFn: ({ signal }) => requestJson<{ items: PoolQuestionView[] }>('/questions/details', {
      method: 'POST', body: JSON.stringify({ questionIds: ids }), signal,
    }),
    enabled: valid && needDetails,
  });
  const targets = needDetails ? details.data?.items ?? [] : questions;
  const subject = targets[0]?.subject ?? '';
  const mixed = targets.some(q => q.subject !== subject);
  const ready = valid && !!targets.length && !mixed;
  const tree = useTaxonomy(subject, ready);
  const save = useMutation({
    mutationFn: async () => {
      const topicIds = tags.map(name => {
        const node = tree.data?.find(item => item.name === name);
        if (!node) throw new Error('考点已变更，请重新选择');
        return node.id;
      });
      return taxonomyApi.batch({ mode, questionIds: ids, topicIds });
    },
    onSuccess: result => {
      refreshSharedQuestion(client);
      push('已更新 ' + result.count + ' 道题的考点', 'success');
      close();
      done?.();
    },
  });
  return (
    <ModalDialog open title={'批量设置考点 · ' + ids.length + ' 题'} onClose={close}
      preventClose={save.isPending || creating}>
      <fieldset className="space-y-4 text-sm" disabled={save.isPending}>
        {!valid && <p role="alert">请选择最多 200 道已保存的题目。</p>}
        {details.isLoading && <p role="status">正在核对学科…</p>}
        {details.error && <p role="alert">{details.error.message}</p>}
        {mixed && <p role="alert">所选题目包含不同学科，请按学科分别设置。</p>}
        {ready && (
          <>
            <div className="flex flex-wrap gap-4">
              <label><input type="radio" checked={mode === 'append'} onChange={() => setMode('append')} /> 追加考点</label>
              <label><input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} /> 替换全部考点</label>
            </div>
            <p>{mode === 'append' ? '已有主考点的题目保留原主考点，其余题目使用所选主考点。' : '所选考点将覆盖原有标签。'}
              修改同步到引用这些题目的试卷。</p>
            <TaxonomyPicker subject={subject} value={tags} onChange={setTags} />
            {save.error && <p role="alert">{save.error.message}</p>}
            <Button disabled={!tags.length || creating || save.isPending} onClick={() => save.mutate()}>
              确认{mode === 'append' ? '追加' : '替换'}
            </Button>
          </>
        )}
      </fieldset>
    </ModalDialog>
  );
}
