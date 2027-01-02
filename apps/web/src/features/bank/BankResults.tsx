import { BatchTaxonomy } from './BatchTaxonomy';
import { useQuestionDetail, AnswerPreview } from './QuestionDetail';
import { Check, Eye, FileSearch, PencilRuler, RotateCcw, Trash2 } from 'lucide-react';
import { getPoolStatusMeta } from '@/lib/format';
import { Checkbox } from '@/components/ui/controls';
import { Button } from '@/components/ui/primitives';
import { OverflowMenu } from '@/components/ui/overflow-menu';
import { cn } from '@/components/ui/utils';
import { QuestionActions, QuestionReferences } from '../papers/QuestionActions';
import { percentage, sourceOf } from '../mistakes/assessment';
import { Question } from './Question';
import {
  category, classRate, difficulty, hasCatalogSvg, isAssemblablePoolQuestion, isMissingFigure,
  isPendingVectorReview, officialTopicsOf, pageSize, type BankQuestion,
} from './catalog';
import type { BankState } from './useBank';

export function BankResults({ bank }: { bank: BankState }) {
  const {
    selectedMap, client, offset, similar, setSimilar, solution, setSolution, reference, setReference,
    setEditing, setQuick, setReview, setRedraw, redrawTrigger, redraws, classroom, feed, sources,
    batches, rates, page, items, count, manage, selected, loading, error, resetFocus, reset,
  } = bank;
  const detail = useQuestionDetail(bank.push);
  const paginated = count > pageSize;
  const bulkBarSpace = selected.length > 0 && 'pb-24 max-sm:pb-36';
  return (
    <>
      <div className="hb-between hb-results">
        <div className="hb-row">
          <QuestionActions
            manage={manage}
            items={items}
            selected={selected}
            score={selected.reduce((sum, q) => sum + q.defaultMaxScore, 0)}
            assemble={() => setQuick(true)}
          />
          <BatchTaxonomy questions={selected} />
        </div>
        <div className="hb-row">
          <span className="hb-note">
            {similar && '同考点相似题 · '}共 {count} 题
          </span>
          <button type="button" className="hb-link" onClick={reset}>
            <RotateCcw size={14} />
            重置筛选
          </button>
        </div>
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
            type="button"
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
          const missingFig = isMissingFigure(q);
          const pendingVec = isPendingVectorReview(q);
          const canAssemble = isAssemblablePoolQuestion(q);
          const hasFigureTools = Boolean(q.figureImageKey || hasCatalogSvg(q) || missingFig || pendingVec);
          const sourceLabel = refs?.at(-1)?.title ?? (q.usageCount ? '关联试卷' : '');
          const metaParts = [
            difficulty(q),
            category(q),
            q.assessmentSource ? sourceOf('', q.assessmentSource) : '',
            sourceLabel,
          ].filter(Boolean);
          const officialTags = officialTopicsOf(q);
          const statusLabel = missingFig
            ? '缺配图'
            : pendingVec
              ? '待审矢量图'
              : q.poolStatus !== 'verified'
                ? getPoolStatusMeta(q.poolStatus).label
                : q.answerSource === 'ai_generated'
                  ? 'AI 拟答'
                  : '';

          const handlePrimaryRepair = (e: React.MouseEvent<HTMLButtonElement>) => {
            if (missingFig) {
              redrawTrigger.current = e.currentTarget;
              setRedraw(q);
            } else if (pendingVec) {
              void detail(q, setReview);
            } else {
              void detail(q, setEditing);
            }
          };

          const primaryLabel = missingFig ? '补绘配图' : pendingVec ? '审定配图' : '核对入库';

          return (
            <li
              className="hb-panel hb-card"
              key={q.id}
              data-pool-question-id={q.id}
              data-selected={checked || undefined}
            >
              <div className="hb-row hb-card-head">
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
                {officialTags.map((tag, index) => (
                  <span className={cn('hb-tag', index === 0 ? 'hb-tag-primary' : 'hb-tag-sub')} key={tag}>
                    {tag}
                  </span>
                ))}
                <span className={cn('hb-card-meta', difficulty(q) === '压轴' && 'is-hard')}>
                  {metaParts.join(' · ')}
                </span>
                {classroom && (
                  <span className="hb-card-stat ml-auto">
                    {rate != null ? (
                      <>
                        本班错误率 <b className={rate >= 0.3 ? 'hb-risk' : ''}>{percentage(rate, 1)}</b>
                      </>
                    ) : (
                      hasClassStats && <span className="hb-stat-empty">暂无已核分数据</span>
                    )}
                  </span>
                )}
              </div>

              {q.matchMeta && (
                <small className="hb-note">{q.matchMeta.reason || q.matchMeta.label}</small>
              )}

              {q.summary ? <AnswerPreview question={q} open={solution === q.id} /> :
                <Question q={q} answers={solution === q.id} />}

              <div className="hb-between hb-card-foot">
                <div className="hb-row hb-note">
                  <span className="hb-score-pill">{q.defaultMaxScore} 分</span>
                  {statusLabel && <span className="hb-tag hb-warn">{statusLabel}</span>}
                </div>

                <div className="hb-actions">
                  <button
                    type="button"
                    className="hb-link"
                    aria-expanded={solution === q.id}
                    onClick={() => setSolution(solution === q.id ? '' : q.id)}
                  >
                    {solution === q.id ? '收起解析' : q.summary && hasCatalogSvg(q) ? '查看配图与解析' : '查看解析'}
                  </button>
                  <button type="button" className="hb-link" disabled={busy} onClick={() => void detail(q, setEditing)}>
                    校题
                  </button>
                  <OverflowMenu
                    iconOnly
                    variant="ghost"
                    ariaLabel={`第 ${i + 1} 题更多操作`}
                    disabled={busy}
                    items={[
                      {
                        id: 'similar',
                        label: '找相似题',
                        icon: <FileSearch className="h-3.5 w-3.5" aria-hidden="true" />,
                        onSelect: () => {
                          reset();
                          setSimilar(q);
                        },
                      },
                      {
                        id: 'redraw',
                        label: redraws.pending.includes(q.id) ? '配图重绘中…' : 'AI 矢量重绘',
                        icon: <PencilRuler className="h-3.5 w-3.5" aria-hidden="true" />,
                        hidden: !hasFigureTools,
                        disabled: redraws.pending.includes(q.id),
                        onSelect: (trigger) => {
                          redrawTrigger.current = trigger ?? null;
                          setRedraw(q);
                        },
                      },
                      {
                        id: 'view-figure',
                        label: hasCatalogSvg(q) ? '审矢量图' : '查看配图',
                        icon: <Eye className="h-3.5 w-3.5" aria-hidden="true" />,
                        hidden: !hasFigureTools || missingFig || pendingVec,
                        onSelect: () => void detail(q, setReview),
                      },
                      {
                        id: 'refs',
                        label: reference === q.id ? '收起引用来源' : `引用来源（${q.usageCount} 次）`,
                        hidden: q.usageCount <= 0,
                        onSelect: () => setReference(reference === q.id ? '' : q.id),
                      },
                      {
                        id: 'delete',
                        label: '删除题目',
                        icon: <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />,
                        destructive: true,
                        separatorBefore: true,
                        onSelect: (trigger) => manage.prepare('delete', trigger ?? null, [q]),
                      },
                    ]}
                  />
                  {canAssemble ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-pressed={checked}
                      className={cn(
                        'hb-basket-btn',
                        checked && 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-bg)] text-[var(--verdict-correct)]',
                      )}
                      onClick={() => manage.toggle(q.id, false)}
                    >
                      {checked ? <><Check size={13} /> 已入篮</> : '+ 加入试题篮'}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      className="hb-basket-btn border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] text-[var(--verdict-review)] hover:border-[var(--verdict-review)]"
                      onClick={handlePrimaryRepair}
                    >
                      {primaryLabel}
                    </Button>
                  )}
                </div>
              </div>
              <QuestionReferences question={q} open={reference === q.id} />
              {job?.error && (
                <div role="alert" className="hb-risk">
                  <span>{job.error}</span>
                  {job.action === '删除题目' ? (
                    <button
                      type="button"
                      className="hb-link"
                      onClick={(e) => manage.prepare('delete', e.currentTarget, [q])}
                    >
                      重试删除
                    </button>
                  ) : (
                    <button type="button" className="hb-link" onClick={() => manage.verify(q)}>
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
            type="button"
            className="hb-btn"
            disabled={!offset || page.isFetching}
            onClick={() => resetFocus(offset - pageSize)}
          >
            上一页
          </button>
          第 {offset / pageSize + 1} / {Math.ceil(count / pageSize)} 页
          <button
            type="button"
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
