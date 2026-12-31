import { useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowRight, ChevronLeft, ChevronRight, ScanLine, Send } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import type { TeacherDeskModel } from '../batches/BatchesPage';
import { withClassId } from './useTeacherNav';
import { Study } from './Study';

function BatchProgressRail({ item }: { item: TeacherDeskModel['ledger']['queue'][number] }) {
  const bc = item.row.batch?.counts;
  const ac = item.row.assignment?.counts;
  const settled = Math.max(0, item.meta.doneCount - item.meta.reviewCount);
  const review = item.meta.reviewCount;
  const failed = item.meta.failedCount;
  const total = Math.max(1, bc?.total ?? ac?.submittedCount ?? settled + review + failed + item.meta.runningCount);
  const settledPct = Math.min(100, Math.round((settled / total) * 1000) / 10);
  const reviewPct = Math.min(100 - settledPct, Math.max(review > 0 ? 4 : 0, Math.round((review / total) * 1000) / 10));
  const failedPct = Math.min(
    Math.max(0, 100 - settledPct - reviewPct),
    Math.max(failed > 0 ? 4 : 0, Math.round((failed / total) * 1000) / 10),
  );

  return (
    <div className="desk-progress-rail" aria-hidden="true">
      {settledPct > 0 && <span className="desk-seg-settled" style={{ width: `${settledPct}%` }} />}
      {reviewPct > 0 && <span className="desk-seg-review" style={{ width: `${reviewPct}%` }} />}
      {failedPct > 0 && <span className="desk-seg-failed" style={{ width: `${failedPct}%` }} />}
    </div>
  );
}

export function DeskFocus({ ledger, classId }: { ledger: TeacherDeskModel['ledger']; classId: string }) {
  const { queue, listSourcesComplete, listSourcesError } = ledger;
  const ready = ledger.ready.filter(({ row }) => row.assignment);
  const [selected, setSelected] = useState<string>();
  const [step, setStep] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const reduced = useReducedMotion() ?? false;

  const foundIdx = queue.findIndex((item) => item.row.batchId === selected);
  const index = foundIdx >= 0 ? foundIdx : 0;
  const current = queue[index];

  function move(delta: 1 | -1) {
    if (!queue.length) return;
    const next = (index + queue.length + delta) % queue.length;
    setDir(delta);
    setStep((n) => n + delta);
    setSelected(queue[next].row.batchId);
  }

  const swapKey = current?.row.batchId ?? (listSourcesError ? 'error' : listSourcesComplete ? 'empty' : 'sync');

  return (
    <section className="desk-focus" aria-label="阅卷待办">
      <div className="desk-feature">
        <Study step={step} hasPending={Boolean(current)} />
        <div className="desk-copy">
          <div className="desk-eyebrow">
            <span className="desk-eyebrow-tag">
              <span className="desk-live-dot" data-active={Boolean(current)} aria-hidden="true" />
              <ScanLine size={16} />
              待我复核
            </span>
            <span className="desk-rule" />
            <span className="desk-queue-total">{listSourcesComplete ? queue.length : '—'} 个批次</span>
            {queue.length > 1 && (
              <div className="desk-paging">
                <button type="button" aria-label="上一批" onClick={() => move(-1)}>
                  <ChevronLeft size={15} />
                </button>
                {queue.length <= 6 && (
                  <span className="desk-paging-dots" aria-hidden="true">
                    {queue.map((item, idx) => (
                      <i key={item.row.batchId} data-current={idx === index} />
                    ))}
                  </span>
                )}
                <button type="button" aria-label="下一批" onClick={() => move(1)}>
                  <ChevronRight size={15} />
                </button>
              </div>
            )}
          </div>

          <div aria-live="polite" aria-atomic="true">
            <motion.div
              key={swapKey}
              initial={reduced ? false : { opacity: 0.48, x: dir * 7 }}
              animate={{ opacity: 1, x: 0 }}
              transition={reduced ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
              className="desk-focus-body"
            >
              {current ? (
                <>
                  <h2>{current.displayTitle}</h2>
                  <p>
                    {current.className && current.className + ' · '}
                    {current.meta.doneCount} 份已批阅 · {current.meta.reviewCount} 份待确认
                    {current.meta.failedCount > 0 ? ` · ${current.meta.failedCount} 份失败待重试` : ''}
                  </p>
                  <BatchProgressRail item={current} />
                </>
              ) : listSourcesError ? (
                <>
                  <h2>待复核状态待确认</h2>
                  <p>列表同步失败，请在下方重试。</p>
                </>
              ) : (
                <>
                  <h2>{listSourcesComplete ? '暂无待复核答卷' : '待复核批次同步中'}</h2>
                  <p>可拖入答卷图片、PDF 或粘贴截图快速批改</p>
                </>
              )}
            </motion.div>
          </div>

          {current && (
            <Link className="desk-primary desk-cta" to={withClassId(`/batches/${current.row.batchId}/review`, classId)}>
              开始复核 <ArrowRight size={17} />
            </Link>
          )}
        </div>
      </div>

      <section className="desk-outbox" aria-label="待发还">
        <h2 className="desk-eyebrow">
          <Send size={17} />待发还 <span className="desk-badge">{listSourcesComplete ? ready.length : '—'}</span>
        </h2>
        <div className="desk-returns">
          {ready.map(({ row, displayTitle, className, meta }) => (
            <Link key={row.batchId} to={withClassId(`/batches/${row.batchId}`, classId)}>
              <div>
                <strong title={displayTitle}>{displayTitle}</strong>
                <small>
                  {className && className + ' · '}
                  {meta.returnableCount} 份答卷
                </small>
              </div>
              <ArrowRight size={16} />
            </Link>
          ))}
          {!ready.length && (
            <p>{listSourcesError ? '待发还状态待确认，请在下方重试' : listSourcesComplete ? '已处理完毕' : '待发还批次同步中'}</p>
          )}
        </div>
      </section>
    </section>
  );
}
