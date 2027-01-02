import { ShoppingBasket, Trash2 } from 'lucide-react';
import { total } from '../paper-builder/structure';
import type { BankState } from './useBank';

export function Basket({ bank }: { bank: BankState }) {
  const {
    selectedMap, setSelectedMap, setBuilding, sources, rates, feed,
    all, manage, ready, sections, score, resetFocus,
  } = bank;
  return (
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
            <div className="hb-row">
              <span>{s.items.length} 题 · {total(s.items)} 分</span>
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
          </div>
        ))}
        {!ready.length && <p className="hb-note">勾选已审定题目加入试题篮</p>}
        <div className="hb-between hb-cartline">
          总分{' '}
          <span>
            <strong>{score}</strong> 分
          </span>
        </div>
        <button
          className="hb-btn hb-primary"
          disabled={bank.restoring || !ready.length || ready.length > 200 || ready.some((q) => manage.batch.busy(q.id))}
          onClick={() => {
            resetFocus();
            setBuilding(true);
          }}
        >
          进入组卷中心 →
        </button>
        {ready.length > 200 && <p className="hb-risk">一张试卷最多 200 题</p>}
        {(sources.isError || rates.isError || feed.isError || all.isError) && (
          <p role="alert" className="hb-note hb-risk">部分历史数据读取失败，筛选结果可能不完整。</p>
        )}
      </div>
    </section>
  );
}
