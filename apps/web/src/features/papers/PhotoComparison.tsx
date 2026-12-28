import { useState } from 'react';
import { MathText } from '@/components/MathText';
import type { PoolPhotoDraft, PoolPhotoItem } from './PoolPhotoSession';

function comparable(stem: string) {
  return stem.replaceAll('²', '^2').replaceAll('³', '^3').replaceAll('−', '-').replace(/\s+/g, '');
}

function differences(a: PoolPhotoDraft, b: PoolPhotoDraft) {
  const fields = [
    ['题型', 'kind'], ['选项', 'optionsText'], ['答案', 'answerLatex'],
    ['解析', 'analysisLatex'], ['图注', 'figureCaption'], ['分值', 'maxScoreText'],
  ] as const;
  const changes = fields.filter(([, key]) => a[key].trim() !== b[key].trim()).map(([name]) => name);
  return changes.length ? changes.join('、') + '不同' : '题干相同，请核对配图与小问';
}

export function PhotoComparison({ active, items, edit }: {
  active: PoolPhotoItem;
  items: readonly PoolPhotoItem[];
  edit: (change: Partial<PoolPhotoDraft>) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const draft = active.draft;
  if (!draft?.stemLatex.trim() || active.status !== 'ready' || active.pooled) return null;
  const stem = comparable(draft.stemLatex);
  const batch = items.flatMap((item, index) => {
    if (item.id === active.id || item.status !== 'ready' || !item.draft ||
        comparable(item.draft.stemLatex) !== stem) return [];
    return [{
      id: item.id, label: `第 ${index + 1} 张 · ${differences(draft, item.draft)}`,
      stem: item.draft.stemLatex,
      answer: item.draft.answerLatex,
    }];
  });
  const library = (active.result?.similarPaperQuestions ?? []).map(hit => ({
    id: hit.id, label: `${hit.paperTitle} · 第 ${hit.no} 题`, stem: hit.stemLatex, answer: '',
  }));
  const candidates = [...batch, ...library];
  if (!candidates.length && !draft.keepSeparate) return null;
  return (
    <section aria-label="拍照查重复核" className="space-y-2 text-sm">
      {candidates.length > 0 && (
        <details onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary className="cursor-pointer">核对相似题 · 本批 {batch.length} 道，试卷 {library.length} 道</summary>
          {expanded && <div className="grid gap-3 py-2 sm:grid-cols-2">
            <div>
              <b>当前草稿</b>
              <MathText text={draft.stemLatex} />
              {draft.answerLatex && <MathText text={draft.answerLatex} />}
            </div>
            <div className="space-y-2">
              {candidates.map(({ id, label, stem, answer }) => (
                <div key={id}>
                  <b>{label}</b>
                  <MathText text={stem} />
                  {answer && <MathText text={answer} />}
                </div>
              ))}
            </div>
          </div>}
        </details>
      )}
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={draft.keepSeparate ?? false}
          onChange={event => edit({ keepSeparate: event.target.checked })} />
        将这份草稿存为独立题版
      </label>
    </section>
  );
}
