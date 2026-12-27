import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowUp, ArrowDown, FileText, Printer } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { paperExportApi } from '@/lib/paperExportApi';
import { ModalDialog } from '@/components/ui/primitives';
import { Question } from '../bank/Question';
import { difficulty, loadCatalog, requiresReview } from '../bank/catalog';
import { alternatives, groupQuestions, move, numbered, total, type Section } from './structure';
import { downloadWord } from './word';
import './builder.css';

const components = ['主标题', '副标题', '考生信息栏', '装订密封线', '得分评卷栏', '注意事项'];
const numerals = ['一', '二', '三', '四', '五'];
type Operation = { kind: 'score' | 'swap'; group: number; index?: number };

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

export function PaperBuilder({
  initial,
  back,
}: {
  initial: PoolQuestionView[];
  back: (rows: PoolQuestionView[]) => void;
}) {
  const [sections, setSections] = useState(() => groupQuestions(initial));
  const [teacher, setTeacher] = useState(false);
  const [visible, setVisible] = useState(new Set(components));
  const [title, setTitle] = useState((initial[0]?.subject || '数学') + ' · 专项练习卷');
  const [subtitle, setSubtitle] = useState('课堂巩固练习');
  const [op, setOp] = useState<Operation>();
  const [points, setPoints] = useState('');
  const [notice, setNotice] = useState('请在指定区域作答，解答题须写出必要的推理和计算过程。');
  const sheet = useRef<HTMLDivElement>(null);
  const saved = useRef<{ key: string; id: string } | null>(null);
  const navigate = useNavigate();
  const client = useQueryClient();
  const items = sections.flatMap((s) => s.items);
  const pending = items.filter((i) => requiresReview(i.q));
  const group = op && sections[op.group];
  const target = op?.index != null ? group?.items[op.index] : undefined;
  const catalog = useQuery({
    queryKey: ['pool-questions', { poolStatus: 'all' }, 'replacement'],
    queryFn: ({ signal }) => loadCatalog({ poolStatus: 'all' }, signal),
    enabled: op?.kind === 'swap',
  });
  const similar =
    target && catalog.data
      ? alternatives(target.q, catalog.data.items, new Set(items.map((i) => i.q.id)))
      : [];
  const payload = numbered(items);
  const action = useMutation({
    mutationFn: async (mode: 'pdf' | 'word' | 'tex' | 'publish' | 'edit') => {
      if (mode === 'pdf') {
        await document.fonts.ready;
        await Promise.all([...sheet.current!.querySelectorAll('img')].map((img) => img.decode()));
        window.print();
        return;
      }
      if (mode === 'word') return downloadWord(sheet.current!, title);
      const body = { title: title.trim(), subject: initial[0]?.subject ?? '', items: payload };
      const key = JSON.stringify([body, items.map((i) => i.q.updatedAt)]);
      if (saved.current?.key !== key) {
        const result = await api.assemblePaper(body);
        saved.current = { key, id: result.paper.id };
        for (const k of ['papers', 'pool-questions', 'question-references'])
          void client.invalidateQueries({ queryKey: [k] });
      }
      const id = saved.current.id;
      if (mode === 'edit') return navigate('/papers/' + encodeURIComponent(id));
      if (mode === 'publish') return navigate('/batches?create=assignment&paperId=' + encodeURIComponent(id));
      const review = await paperExportApi.preflightPaperExport(id);
      if (review.missingCount) throw new Error('还有 ' + review.missingCount + ' 处缺图，请保存并校题后导出');
      await paperExportApi.downloadPaperExport(id, review.recommendedTexFormat, title, {
        showAnswers: teacher,
      });
    },
  });
  const blocked = !title.trim() || pending.length > 0 || action.isPending || !items.length;
  function changeGroup(index: number, rows: Section['items']) {
    setSections(
      sections.map((s, i) => (i === index ? { ...s, items: rows } : s)).filter((s) => s.items.length),
    );
  }
  function editScore(group: number, index?: number) {
    setPoints(index == null ? '' : String(sections[group].items[index].score));
    setOp({ kind: 'score', group, index });
  }
  return (
    <div className="hb-work hb-builder">
      <header className="hb-between hb-head">
        <div className="hb-row">
          <button className="hb-link" disabled={action.isPending} onClick={() => back(items.map((i) => i.q))}>
            <ArrowLeft size={15} />
            返回题库
          </button>
          <h1>组卷中心</h1>
        </div>
        <div className="hb-actions">
          <button
            className="hb-btn"
            disabled={!title.trim() || action.isPending}
            onClick={() => action.mutate('edit')}
          >
            保存并校题
          </button>
          <button className="hb-btn" disabled={blocked} onClick={() => action.mutate('pdf')}>
            <Printer size={15} />
            导出 PDF
          </button>
          <button className="hb-btn" disabled={blocked} onClick={() => action.mutate('word')}>
            <FileText size={15} />
            导出 Word
          </button>
          <button className="hb-btn" disabled={blocked} onClick={() => action.mutate('tex')}>
            导出 LaTeX
          </button>
          <button className="hb-btn hb-primary" disabled={blocked} onClick={() => action.mutate('publish')}>
            发布为班级作业 →
          </button>
        </div>
      </header>
      {action.error && (
        <p role="alert" className="hb-risk">
          {action.error.message}
        </p>
      )}
      <div className="hb-studio">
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
      </div>
      {op && group && (
        <ModalDialog
          open
          onClose={() => setOp(undefined)}
          title={
            op.kind === 'score'
              ? group.kind + ' · ' + (target ? '改分值' : '批量设分')
              : '换一题 · 同考点同难度'
          }
        >
          <div className="hb-work hb-stack">
            {op.kind === 'score' ? (
              <>
                <label>
                  每题分值　
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="hb-field"
                    value={points}
                    onChange={(e) => setPoints(e.target.value)}
                  />
                </label>
                <button
                  className="hb-btn hb-primary"
                  disabled={
                    !points ||
                    Number(points) < 0 ||
                    Number(points) > 100000 ||
                    !Number.isFinite(Number(points))
                  }
                  onClick={() => {
                    changeGroup(
                      op.group,
                      group.items.map((item) =>
                        !target || target === item
                          ? { ...item, score: Math.round(Number(points) * 100) / 100 }
                          : item,
                      ),
                    );
                    setOp(undefined);
                  }}
                >
                  应用
                </button>
              </>
            ) : (
              <>
                {!similar.length && (
                  <p>
                    {catalog.isLoading
                      ? '加载候选题…'
                      : (catalog.error?.message ?? '暂无同题型、同考点、同难度的其他题')}
                  </p>
                )}
                {similar.map((q) => (
                  <div className="hb-panel" key={q.id}>
                    <Question q={q} />
                    <button
                      className="hb-btn hb-primary"
                      onClick={() => {
                        changeGroup(
                          op.group,
                          group.items.map((item) => (item === target ? { ...item, q } : item)),
                        );
                        setOp(undefined);
                      }}
                    >
                      换成这题
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
