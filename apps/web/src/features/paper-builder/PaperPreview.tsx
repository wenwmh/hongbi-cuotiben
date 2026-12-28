import { Question } from '../bank/Question';
import { move, total } from './structure';
import { numerals } from './usePaperBuilder';
import type { BuilderState } from './usePaperBuilder';

export function PaperPreview({ builder }: { builder: BuilderState }) {
  const {
    sections, teacher, visible, title, subtitle, setOp, notice, sheet, items, payload, changeGroup,
    editScore,
  } = builder;
  return (
    <>
      <section className="hb-preview">
        <div className="hb-between hb-note no-print">
          <span>
            A4 纵向　/　{items.length} 题　·　{total(items)} 分
          </span>
          <span>{teacher ? '教师卷 · 含答案和解析' : '学生卷 · 无答案'}</span>
        </div>
        <div className="hb-sheet" ref={sheet}>
          {visible.has('装订密封线') && <div className="hb-binding">装订线内不要答题</div>}
          {visible.has('主标题') && <h1>{title}</h1>}
          {visible.has('副标题') && <p className="hb-sub">{subtitle}</p>}
          {visible.has('考生信息栏') && (
            <p className="hb-sub">班级 __________　姓名 __________　学号 __________</p>
          )}
          {visible.has('得分评卷栏') && (
            <table>
              <tbody>
                <tr>
                  <td>题号</td>
                  {sections.map((s, i) => (
                    <td key={s.kind}>{numerals[i]}</td>
                  ))}
                  <td>总分</td>
                  <td>评卷人</td>
                </tr>
                <tr>
                  <td>得分</td>
                  {sections.map((s) => (
                    <td key={s.kind} />
                  ))}
                  <td />
                  <td />
                </tr>
              </tbody>
            </table>
          )}
          {visible.has('注意事项') && (
            <p className="hb-notice">
              <b>注意事项　</b>
              {notice}
            </p>
          )}
          {sections.map((s, i) => (
            <section key={s.kind}>
              <h2>
                {numerals[i]}、{s.kind}（共 {s.items.length} 题，{total(s.items)} 分）
              </h2>
              {s.items.map((item, j) => {
                const index = items.indexOf(item);
                const overrides = payload[index].partScoresOverride;
                const q = overrides
                  ? { ...item.q, parts: item.q.parts.map((p) => ({ ...p, maxScore: overrides[p.id] })) }
                  : item.q;
                return (
                  <article key={q.id} tabIndex={0}>
                    <div className="hb-qtools no-print">
                      <button onClick={() => setOp({ kind: 'swap', group: i, index: j })}>⇄ 换一题</button>
                      {item.previous && (
                        <button disabled={items.some(other => other.q.id === item.previous?.id)}
                          onClick={() => changeGroup(i, s.items.map(row =>
                            row === item && row.previous ? { score: row.score, q: row.previous } : row))}>
                          撤销换题
                        </button>
                      )}
                      <button onClick={() => editScore(i, j)}>改分值</button>
                      <button disabled={!j} onClick={() => changeGroup(i, move(s.items, j, -1))}>
                        上移
                      </button>
                      <button
                        disabled={j === s.items.length - 1}
                        onClick={() => changeGroup(i, move(s.items, j, 1))}
                      >
                        下移
                      </button>
                      <button
                        className="hb-risk"
                        disabled={items.length === 1}
                        onClick={() =>
                          changeGroup(
                            i,
                            s.items.filter((r) => r !== item),
                          )
                        }
                      >
                        移出
                      </button>
                    </div>
                    <div className="hb-number">
                      {index + 1}.（{item.score} 分）
                    </div>
                    <Question q={q} answers={teacher} />
                  </article>
                );
              })}
            </section>
          ))}
        </div>
      </section>
    </>
  );
}
