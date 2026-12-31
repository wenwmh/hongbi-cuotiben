import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarClock, CheckCircle2, ChevronRight, CircleAlert, CircleDashed, Files, FileText, ScanLine, Trash2,
} from 'lucide-react';
import { Checkbox } from '@/components/ui/controls';
import { withClassId } from '../../desk/useTeacherNav';
import type { TeacherDeskModel } from '../BatchesPage';
import { AssignmentPanel } from './AssignmentPanel';

type Item = TeacherDeskModel['ledger']['items'][number];

const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });

function gradingStatus({ row, meta }: Item) {
  if (meta.failedCount) return `${meta.failedCount} 份失败`;
  if (meta.runningCount) return '批改中';
  if (meta.ungradedCount) return null;
  if (!row.assignment && meta.done) return '已完成';
  if (meta.returnableCount) return '待发还';
  if (row.assignment?.counts.returnedCount || row.batch?.published) return '已发还';
  if (meta.doneCount) return '已批阅';
  return row.assignment ? '待提交' : '待传卷';
}

export function AssessmentRow({ model, item }: { item: Item; model: TeacherDeskModel }) {
  const { filterClassId, assignmentsQuery } = model.route;
  const { reports, batchManagement, manageRowById } = model.ledger;
  const { row, meta, displayTitle, className, paperName } = item;
  const { batchId, assignment } = row;
  const path = `/batches/${batchId}`;
  const manageRow = manageRowById.get(batchId);
  const isDeleting = batchManagement.busy(batchId);
  const checked = batchManagement.selectedIds.has(batchId);
  const [panel, setPanel] = useState<'send' | 'missing' | null>(null);
  const panelAvailable = panel === 'send' ? meta.ungradedCount > 0 : meta.dueSoon;
  useEffect(() => {
    if (panel && !panelAvailable) setPanel(null);
  }, [panel, panelAvailable]);

  const Icon = assignment ? Files : FileText;
  const kind = assignment ? '在线作业' : row.classId ? '教师传卷' : '自由直批';
  const type = assignment || assignmentsQuery.isSuccess ? kind
    : assignmentsQuery.isError ? '作业类型待确认' : '作业类型同步中';
  const status = gradingStatus(item);
  const StateIcon = meta.failedCount ? CircleAlert : status?.startsWith('已') ? CheckCircle2 : CircleDashed;
  const created = new Date(row.createdAt);
  const counts = assignment?.counts;
  const received = counts?.studentCount
    ? `已交 ${counts.submittedCount} / ${counts.studentCount}`
    : `${row.batch?.counts.total ?? counts?.submittedCount ?? 0} 份`;
  const total = Math.max(row.batch?.counts.total ?? 0, meta.doneCount + meta.runningCount);

  return (
    <article data-slot="assessment-ledger-row" aria-busy={isDeleting} data-selected={checked}>
      <div className="ledger-line">
        <div className="ledger-title">
          <label>
            <Checkbox
              aria-label={`选择任务 ${displayTitle}`}
              checked={checked}
              disabled={isDeleting}
              onCheckedChange={value => batchManagement.select(batchId, Boolean(value))}
            />
          </label>
          <Icon size={18} />
          <Link
            to={withClassId(path + (reports ? '?tab=stats' : ''), filterClassId)}
            title={paperName ? `${displayTitle} · 试卷：${paperName}` : displayTitle}
          >
            {displayTitle}
          </Link>
        </div>
        <span className="ledger-kind" title={className}>
          {type}{className && <small>{className}</small>}
        </span>
        <div className="ledger-count">
          {meta.dueSoon ? (
            <button type="button" aria-label={`${received}，查看临近截止未交名单`} aria-expanded={panel === 'missing'}
              onClick={() => setPanel(panel === 'missing' ? null : 'missing')}>
              {received}<CalendarClock size={14} />
            </button>
          ) : received}
        </div>
        <time dateTime={row.createdAt}>{Number.isNaN(created.getTime()) ? '—' : date.format(created).replaceAll('/', '.')}</time>
        <div className="ledger-state">
          {meta.review ? (
            <>
              <Link to={withClassId(path + '/review', filterClassId)} aria-label="待复核" title={`${meta.reviewCount} 份待复核`}>
                <ScanLine size={15} />待复核 <span aria-hidden="true">{meta.reviewCount}</span>
              </Link>
              {meta.failedCount > 0 && (
                <Link
                  to={withClassId(path, filterClassId)}
                  className="text-[var(--verdict-wrong)]"
                  title={`${meta.failedCount} 份答卷批改失败，点击查看并重试`}
                >
                  <CircleAlert size={15} />{meta.failedCount} 份失败
                </Link>
              )}
            </>
          ) : status && (
            <span><StateIcon size={15} />{status}</span>
          )}
          {meta.ungradedCount > 0 && (
            <button type="button" aria-label={`${meta.ungradedCount} 份待送批`} aria-expanded={panel === 'send'}
              onClick={() => setPanel(panel === 'send' ? null : 'send')}>
              <CircleDashed size={15} />待送批
            </button>
          )}
          {meta.runningCount > 0 && (
            <progress aria-label={displayTitle} value={meta.doneCount} max={total} title={`${meta.doneCount}/${total}`} />
          )}
        </div>
        <div className="ledger-actions">
          {manageRow && (
            <button
              type="button"
              aria-label={`删除任务 ${displayTitle}`}
              title={`删除「${displayTitle}」`}
              disabled={isDeleting}
              onClick={event => batchManagement.prepare([manageRow], event.currentTarget)}
            >
              <Trash2 size={15} />
            </button>
          )}
          <ChevronRight size={16} />
        </div>
      </div>
      {panel && assignment && panelAvailable && (
        <div className="flex flex-wrap items-center gap-3 px-5 pb-3 text-sm">
          <AssignmentPanel assignment={assignment} panel={panel} />
        </div>
      )}
    </article>
  );
}
