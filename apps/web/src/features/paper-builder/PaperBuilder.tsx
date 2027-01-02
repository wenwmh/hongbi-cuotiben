import { ArrowLeft, FileArchive, FileText, Printer } from 'lucide-react';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { PageHeader } from '@/components/ui/page-header';
import { OverflowMenu } from '@/components/ui/overflow-menu';
import { SwapChoices } from './SwapChoices';
import './builder.css';
import { usePaperBuilder } from './usePaperBuilder';
import { PaperInspector } from './PaperInspector';
import { PaperPreview } from './PaperPreview';

export function PaperBuilder(props: Parameters<typeof usePaperBuilder>[0]) {
  const builder = usePaperBuilder(props);
  const {
    back, title, op, setOp, points, setPoints, items, group, target, action,
    blocked, changeGroup,
  } = builder;
  return (
    <div className="hb-work hb-builder">
      <PageHeader
        title="组卷中心"
        className="hb-head"
        meta={
          <button type="button" className="hb-link px-0 text-[12px]" disabled={action.isPending} onClick={() => back(items.map((i) => i.q))}>
            <ArrowLeft size={14} />
            返回题库继续选题
          </button>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={!title.trim() || action.isPending}
              onClick={() => action.mutate('edit')}
            >
              保存并校题
            </Button>
            <OverflowMenu
              label="导出试卷"
              ariaLabel="导出试卷"
              disabled={blocked}
              items={[
                {
                  id: 'pdf',
                  label: '导出 PDF',
                  icon: <Printer className="h-3.5 w-3.5" aria-hidden="true" />,
                  onSelect: () => action.mutate('pdf'),
                },
                {
                  id: 'word',
                  label: '导出 Word (.docx)',
                  icon: <FileText className="h-3.5 w-3.5" aria-hidden="true" />,
                  onSelect: () => action.mutate('word'),
                },
                {
                  id: 'tex',
                  label: '导出排版文件 (.zip)',
                  icon: <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />,
                  onSelect: () => action.mutate('tex'),
                },
              ]}
            />
            <Button size="sm" variant="primary" disabled={blocked} onClick={() => action.mutate('publish')}>
              发布为班级作业 →
            </Button>
          </>
        }
      />
      {action.error && (
        <p role="alert" className="hb-risk">
          {action.error.message}
        </p>
      )}
      <div className="hb-studio">
        <PaperInspector builder={builder} />
        <PaperPreview builder={builder} />
      </div>
      {op && group && (
        <ModalDialog
          open
          widthClass={op.kind === 'swap' ? 'max-w-4xl' : undefined}
          onClose={() => setOp(undefined)}
          title={
            op.kind === 'score'
              ? group.kind + ' · ' + (target ? '改分值' : '批量设分')
              : '换一道同考点题'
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
              target && <SwapChoices questionId={target.q.id} score={target.score}
                exclude={items.map(item => item.q.id)}
                choose={q => {
                  changeGroup(op.group, group.items.map(item =>
                    item === target ? { ...item, previous: item.q, q } : item));
                  setOp(undefined);
                }} />
            )}
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
