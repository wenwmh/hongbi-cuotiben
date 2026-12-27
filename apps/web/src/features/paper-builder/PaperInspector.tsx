import { ArrowUp, ArrowDown } from 'lucide-react';
import { difficulty } from '../bank/catalog';
import { move, total, type Section } from './structure';
import { numerals, components } from './usePaperBuilder';
import type { BuilderState } from './usePaperBuilder';

function Quality({ sections }: { sections: Section[] }) {
  const items = sections.flatMap((s) => s.items);
  const tags = new Map<string, number>();
  for (const { q } of items) {
    for (const tag of new Set(q.knowledgePoints)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  }
  function distribution(label: string, count: number) {
    return (
      <div className="hb-topic" key={label}>
        <span>{label}</span>
        <div className="hb-meter">
          <i style={{ width: (100 * count) / items.length + '%' }} />
        </div>
        {count} 题
      </div>
    );
  }
  return (
    <div className="hb-stack">
      <div className="hb-between">
        <h2>试卷质量速览</h2>
        <b>
          {items.length} 题 · {total(items)} 分
        </b>
      </div>
      <h3>难度占比</h3>
      {['基础', '中等', '压轴'].map((level) =>
        distribution(level, items.filter((i) => difficulty(i.q) === level).length),
      )}
      <h3>考点分布</h3>
      {[...tags].sort((a, b) => b[1] - a[1]).map(([tag, n]) => distribution(tag, n))}
    </div>
  );
}

export function PaperInspector({ builder }: { builder: BuilderState }) {
  const {
    sections, setSections, teacher, setTeacher, visible, setVisible, title, setTitle, subtitle,
    setSubtitle, notice, setNotice, pending, editScore,
  } = builder;
  return (
    <>
      <aside className="hb-inspector hb-stack">
        <div className="hb-row">
          {['学生卷', '教师卷'].map((label, i) => (
            <button
              key={label}
              className={'hb-btn flex-1 ' + (teacher === !!i ? 'hb-primary' : '')}
              aria-pressed={teacher === !!i}
              onClick={() => setTeacher(!!i)}
            >
              {label}
            </button>
          ))}
        </div>
        {!!pending.length && (
          <div className="hb-tag hb-warn">{pending.length} 题含待审矢量图，完成校题后可导出、发布。</div>
        )}
        <input
          className="hb-field"
          aria-label="试卷名称"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <h2>试卷部件</h2>
        <div className="hb-parts">
          {components.map((label) => (
            <label className="hb-row" key={label}>
              <input
                type="checkbox"
                checked={visible.has(label)}
                onChange={(e) => {
                  const next = new Set(visible);
                  if (e.target.checked) next.add(label);
                  else next.delete(label);
                  setVisible(next);
                }}
              />
              {label}
            </label>
          ))}
        </div>
        {visible.has('副标题') && (
          <input
            className="hb-field"
            aria-label="编辑副标题"
            value={subtitle}
            onChange={(e) => setSubtitle(e.target.value)}
          />
        )}
        {visible.has('注意事项') && (
          <details>
            <summary>编辑注意事项</summary>
            <textarea
              className="hb-field w-full"
              value={notice}
              onChange={(e) => setNotice(e.target.value)}
            />
          </details>
        )}
        <hr />
        <h2>大题结构</h2>
        {sections.map((s, i) => (
          <div className="hb-between" key={s.kind}>
            <div>
              <b>
                {numerals[i]}、{s.kind}
              </b>
              <p className="hb-note">
                {s.items.length} 题 · {total(s.items)} 分
              </p>
            </div>
            <div className="hb-actions">
              <button className="hb-link" onClick={() => editScore(i)}>
                批量设分
              </button>
              <button
                aria-label={'上移' + s.kind}
                disabled={i === 0}
                onClick={() => setSections(move(sections, i, -1))}
              >
                <ArrowUp size={16} />
              </button>
              <button
                aria-label={'下移' + s.kind}
                disabled={i === sections.length - 1}
                onClick={() => setSections(move(sections, i, 1))}
              >
                <ArrowDown size={16} />
              </button>
            </div>
          </div>
        ))}
        <hr />
        <Quality sections={sections} />
      </aside>
    </>
  );
}
