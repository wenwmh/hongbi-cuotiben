import { ArrowLeft, FileText, Printer } from 'lucide-react';
import { ModalDialog } from '@/components/ui/primitives';
import { Question } from '../bank/Question';
import './builder.css';
import { usePaperBuilder } from './usePaperBuilder';
import { PaperInspector } from './PaperInspector';
import { PaperPreview } from './PaperPreview';

export function PaperBuilder(props: Parameters<typeof usePaperBuilder>[0]) {
  const builder = usePaperBuilder(props);
  const {
    back, title, op, setOp, points, setPoints, items, group, target, catalog, similar, action,
    blocked, changeGroup,
  } = builder;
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
        <PaperInspector builder={builder} />
        <PaperPreview builder={builder} />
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
                      : (catalog.error?.message ?? '暂无符合条件的已审题，已排除待审或缺图题')}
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
