import { useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, ScanLine, Send } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { TeacherDeskModel } from '../batches/BatchesPage';
import { withClassId } from './useTeacherNav';
import { Study } from './Study';

export function DeskFocus({ ledger, classId }: { ledger: TeacherDeskModel['ledger']; classId: string }) {
  const { queue, listSourcesComplete, listSourcesError } = ledger;
  const ready = ledger.ready.filter(({ row }) => row.assignment);
  const [selected, setSelected] = useState<string>();
  const index = Math.max(0, queue.findIndex(item => item.row.batchId === selected));
  const current = queue[index];
  function move(delta: number) {
    const next = (index + queue.length + delta) % queue.length;
    setSelected(queue[next].row.batchId);
  }

  return (
    <section className="desk-focus" aria-label="阅卷待办">
      <div className="desk-feature">
        <Study />
        <div className="desk-copy">
          <div className="desk-eyebrow">
            <ScanLine size={18} />待我复核
            <span className="desk-rule" />
            <span>{listSourcesComplete ? queue.length : '—'} 个批次</span>
            {queue.length > 1 && (
              <div className="desk-paging">
                <button type="button" aria-label="上一批" onClick={() => move(-1)}><ChevronLeft size={15} /></button>
                <button type="button" aria-label="下一批" onClick={() => move(1)}><ChevronRight size={15} /></button>
              </div>
            )}
          </div>
          <div aria-live="polite" aria-atomic="true">
            {current ? (
              <>
                <h2>{current.displayTitle}</h2>
                <p>
                  {current.className && current.className + ' · '}
                  {current.meta.doneCount} 份已批阅 · {current.meta.reviewCount} 份待确认
                  {current.meta.failedCount > 0 ? ` · ${current.meta.failedCount} 份失败待重试` : ''}
                </p>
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
          </div>
          {current && (
            <Link className="desk-primary" to={withClassId(`/batches/${current.row.batchId}/review`, classId)}>
              开始复核 <ArrowRight size={17} />
            </Link>
          )}
        </div>
      </div>
      <section className="desk-outbox" aria-label="待发还">
        <h2 className="desk-eyebrow">
          <Send size={18} />待发还 <span className="desk-badge">{listSourcesComplete ? ready.length : '—'}</span>
        </h2>
        <div className="desk-returns">
          {ready.map(({ row, displayTitle, className, meta }) => (
            <Link key={row.batchId} to={withClassId(`/batches/${row.batchId}`, classId)}>
              <div>
                <strong title={displayTitle}>{displayTitle}</strong>
                <small>{className && className + ' · '}{meta.returnableCount} 份答卷</small>
              </div>
              <ArrowRight size={17} />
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
