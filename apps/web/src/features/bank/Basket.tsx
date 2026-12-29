import { useMutation } from '@tanstack/react-query';
import { requestJson } from '@/lib/api';
import type { BankQuestion } from './catalog';
import { ShoppingBasket, Trash2 } from 'lucide-react';
import { Select } from '@/components/ui/primitives';
import { total } from '../paper-builder/structure';
import type { BankState } from './useBank';

export function Basket({ bank }: { bank: BankState }) {
  const {
    selectedMap, setSelectedMap, changeClass, setBuilding, classes, classroom, feed, sources, rates,
    all, manage, ready, sections, score, resetFocus,
  } = bank;
  const build = useMutation({
    mutationFn: async (rows: BankQuestion[]) => {
      if (!rows.some((q) => q.summary)) return rows;
      const { items } = await requestJson<{ items: BankQuestion[] }>('/questions/details', {
        method: 'POST',
        body: JSON.stringify({ questionIds: rows.map((q) => q.id) }),
      });
      if (items.some((q, i) => q.updatedAt !== rows[i]?.updatedAt || q.poolStatus === 'incomplete')) {
        void bank.client.invalidateQueries({ queryKey: ['pool-questions'] });
        throw new Error('所选题目已更新，请重新核对试题篮。');
      }
      return items;
    },
    onSuccess: (rows) => setBuilding(rows),
    onError: (error) => bank.push(error.message, 'error'),
  });
  return (
    <>
      <section aria-label="试题篮" className="hb-stack hb-cart">
        <div className="hb-panel hb-stack">
          <div className="hb-between">
            <h2 className="hb-row">
              <ShoppingBasket size={19} />
              试题篮
            </h2>
            <b className="hb-tag">{ready.length} 题</b>
          </div>
          {sections.map((s) => (
            <div key={s.kind} className="hb-between hb-cartline">
              <b>{s.kind}</b>
              <span>{s.items.length} 题</span>
              <span>{total(s.items)} 分</span>
              <button
                aria-label={'清空' + s.kind}
                onClick={() => {
                  const next = new Map(selectedMap);
                  for (const item of s.items) next.delete(item.q.id);
                  setSelectedMap(next);
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!ready.length && <p className="hb-note">从题库加入试题</p>}
          <div className="hb-between hb-cartline">
            总分{' '}
            <span>
              <strong>{score}</strong> 分
            </span>
          </div>
          <button
            className="hb-btn hb-primary"
            disabled={build.isPending || !ready.length || ready.length > 200 || ready.some((q) => manage.batch.busy(q.id))}
            onClick={() => {
              resetFocus();
              build.mutate(ready);
            }}
          >
            进入组卷中心 →
          </button>
          {ready.length > 200 && <p className="hb-risk">一张试卷最多 200 题</p>}
        </div>
        <div className="hb-stack hb-note">
          {classroom && (
            <Select
              value={classroom.id}
              aria-label="统计班级"
              options={(classes.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
              onValueChange={changeClass}
            />
          )}
          <p>高频错题按本班未满分题次占比 ≥ 30% 筛选。缺少来源时按标题识别。</p>
          <p>缺少难度与标签时按原分值估算，4 分及以下为基础，10 分及以上为压轴。</p>
          {(sources.isError || rates.isError || feed.isError || all.isError) && (
            <p role="alert">部分历史数据读取失败，筛选结果可能不完整。</p>
          )}
        </div>
      </section>
    </>
  );
}
