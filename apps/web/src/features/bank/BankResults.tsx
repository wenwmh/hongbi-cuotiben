import { BatchTaxonomy } from './BatchTaxonomy';
import { useQuestionDetail, AnswerPreview } from './QuestionDetail';
import { PencilRuler, Trash2, RotateCcw } from 'lucide-react';
import { getPoolStatusMeta } from '@/lib/format';
import { Checkbox } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { QuestionActions, QuestionReferencePill, QuestionReferences } from '../papers/QuestionActions';
import { percentage, sourceOf } from '../mistakes/assessment';
import { Question } from './Question';
import {
  category,
  classRate,
  difficulty,
  hasCatalogSvg,
  pageSize,
  requiresReview,
  topicsOf,
  type BankQuestion,
} from './catalog';
import type { BankState } from './useBank';

export function BankResults({ bank }: { bank: BankState }) {
  const {
    selectedMap,
    client,
    offset,
    similar,
    setSimilar,
    solution,
    setSolution,
    reference,
    setReference,
    setEditing,
    setQuick,
    setReview,
    setRedraw,
    redrawTrigger,
    redraws,
    classroom,
    feed,
    sources,
    batches,
    rates,
    page,
    items,
    count,
    manage,
    selected,
    loading,
    error,
    resetFocus,
    reset,
  } = bank;
  const detail = useQuestionDetail(bank.push);
  const paginated = count > pageSize;
  const bulkBarSpace = selected.length > 0 && 'pb-24 max-sm:pb-36';
  return (
    <>
      <div className="hb-between hb-results">
        <QuestionActions
          manage={manage}
          items={items}
          selected={selected}
          score={selected.reduce((sum, q) => sum + q.defaultMaxScore, 0)}
          assemble={() => setQuick(true)}
        />
        <BatchTaxonomy questions={selected} />
        <span className="hb-note">
          {similar && '同考点相似题 · '}共 {count} 题
        </span>
        <button className="hb-link" onClick={reset}>
          <RotateCcw size={14} />
          重置筛选
        </button>
      </div>
      {page.data?.degraded && (
        <p role="status" className="hb-note">已按题干和公式搜索，语义增强暂时不可用。</p>
      )}
      {loading ? (
        <p>正在读取题库…</p>
      ) : error ? (
        <p role="alert">
          {error.message}
          <button
            className="hb-link"
            onClick={() => void client.invalidateQueries({ queryKey: ['pool-questions'] })}
          >
            重试
          </button>
        </p>
      ) : (
        !items.length && <div className="hb-panel">没有符合条件的题目</div>
      )}
      <ul className={cn('hb-stack', !paginated && bulkBarSpace)} aria-label="题库列表">
        {items.map((q: BankQuestion, i) => {
          const checked = selectedMap.has(q.id);
          const job = manage.batch.byId.get(q.id);
          const busy = manage.batch.busy(q.id);
          const rate = classroom && classRate(q, rates.data?.get(q.id));
          const hasClassStats = classroom && (q.classApplicableCount === 0 ||
            (feed.isSuccess && (!batches.length || rates.isSuccess)));
          const refs = sources.byQuestion?.get(q.id);
          return (
            <li className="hb-panel hb-card" key={q.id} data-pool-question-id={q.id}>
              <div className="hb-row hb-note">
                <Checkbox
                  aria-label={'勾选第 ' + (i + 1) + ' 题'}
                  checked={checked}
                  onClick={(e) => manage.toggle(q.id, e.shiftKey)}
                  onKeyDown={(e) => {
                    if (e.shiftKey && e.key === ' ') {
                      e.preventDefault();
                      if (!e.repeat) manage.toggle(q.id, true);
                    }
                  }}
                />
                {topicsOf(q).map((tag, index) => (
                  <span className="hb-tag" key={tag}>
                    {index === 0 && <b>主 · </b>}{tag}
                  </span>
                ))}
                <span className={difficulty(q) === '压轴' ? 'hb-tag hb-warn' : 'hb-note'}>
                  {difficulty(q)}
                </span>
                <span>{category(q)}</span>
                {q.assessmentSource && <span>{sourceOf('', q.assessmentSource)}</span>}
                {!q.occurrences?.length && (
                  <span>{refs?.at(-1)?.title ?? (q.usageCount ? '关联试卷' : '独立录题')}</span>
                )}
                <span className="ml-auto">
                  本班错误率{' '}
                  {rate != null ? (
                    <b className={rate >= 0.3 ? 'hb-risk' : ''}>{percentage(rate, 1)}</b>
                  ) : (
                    <span className="text-[var(--ink-muted)]">{hasClassStats ? '暂无已核分数据' : '—'}</span>
                  )}
                </span>
                {(q.assemblyCount ?? 0) > 0 && q.assemblyCount !== q.usageCount && (
                  <span>组卷 {q.assemblyCount} 次</span>
                )}
              </div>
              {q.matchMeta && (
                <small>
                  {q.matchMeta.reason || q.matchMeta.label}
                </small>
              )}
              {!!q.occurrences?.length && (
                <p className="hb-note">{q.occurrences.map(o => o.title + ' · 第 ' + o.no + ' 题').join(' / ')}</p>
              )}
              {q.summary ? <AnswerPreview question={q} open={solution === q.id} /> :
                <Question q={q} answers={solution === q.id} />}
              <div className="hb-between">
                <div className="hb-row hb-note">
                  {q.defaultMaxScore} 分 · {getPoolStatusMeta(q.poolStatus).label}
                  {q.answerSource === 'ai_generated' && <span className="hb-tag hb-warn">AI 拟答</span>}
                  <QuestionReferencePill
                    usageCount={q.usageCount}
                    open={reference === q.id}
                    onToggle={() => setReference(reference === q.id ? '' : q.id)}
                  />
                  <button
                    disabled={busy}
                    aria-label={'删除第 ' + (i + 1) + ' 题'}
                    onClick={(e) => manage.prepare('delete', e.currentTarget, [q])}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className="hb-actions">
                  {q.poolStatus === 'candidate' && (
                    <button className="hb-link" disabled={busy} onClick={() => manage.verify(q)}>
                      确认入库
                    </button>
                  )}
                  <button className="hb-link" aria-expanded={solution === q.id} onClick={() => setSolution(solution === q.id ? '' : q.id)}>
                    {solution === q.id ? '收起解析' : q.summary && hasCatalogSvg(q) ? '查看配图与解析' : '查看解析'}
                  </button>
                  <button className="hb-link" disabled={busy} onClick={() => detail(q, setEditing)}>
                    校题与标签
                  </button>
                  {(q.figureImageKey || hasCatalogSvg(q) || requiresReview(q)) && (
                    <>
                      <button className="hb-link" disabled={busy} onClick={() => detail(q, setReview)}>
                        {requiresReview(q) ? '待审矢量图' : hasCatalogSvg(q) ? '审矢量图' : '查看配图'}
                      </button>
                      <button
                        className="hb-link"
                        aria-label="AI 矢量重绘"
                        title="AI 矢量重绘"
                        disabled={busy || redraws.pending.includes(q.id)}
                        onClick={(e) => {
                          redrawTrigger.current = e.currentTarget;
                          setRedraw(q);
                        }}
                      >
                        {redraws.pending.includes(q.id) ? '配图重绘中…' : <PencilRuler size={15} />}
                      </button>
                    </>
                  )}
                  <button
                    className="hb-link"
                    onClick={() => {
                      reset();
                      setSimilar(q);
                    }}
                  >
                    找相似题
                  </button>
                  <button
                    className="hb-btn hb-outline"
                    aria-pressed={checked}
                    onClick={() => manage.toggle(q.id, false)}
                  >
                    {checked ? '已入篮' : '+ 加入试题篮'}
                  </button>
                </div>
              </div>
              <QuestionReferences question={q} open={reference === q.id} />
              {job?.error && (
                <div role="alert" className="hb-risk">
                  <span>{job.error}</span>
                  {job.action === '删除题目' ? (
                    <button
                      className="hb-link"
                      onClick={(e) => manage.prepare('delete', e.currentTarget, [q])}
                    >
                      重试删除
                    </button>
                  ) : (
                    <button className="hb-link" onClick={() => manage.verify(q)}>
                      重试入库
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {paginated && (
        <div className={cn('hb-between', bulkBarSpace)} data-slot="pool-pagination">
          <button
            className="hb-btn"
            disabled={!offset || page.isFetching}
            onClick={() => resetFocus(offset - pageSize)}
          >
            上一页
          </button>
          第 {offset / pageSize + 1} / {Math.ceil(count / pageSize)} 页
          <button
            className="hb-btn"
            disabled={offset + pageSize >= count || page.isFetching}
            onClick={() => resetFocus(offset + pageSize)}
          >
            下一页
          </button>
        </div>
      )}
    </>
  );
}
