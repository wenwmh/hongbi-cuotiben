import { MathText } from '@/components/MathText';
import { Select } from '@/components/ui/primitives';
import { masteryChoices, masteryLabels, type Point, type ReviewResult } from './decision';
import type { Change, Draft } from './draft';

export function ManualDecisionForm({
  result,
  submissionLabel,
  group,
  draft,
  basis,
  canCheckPaper,
  paper,
  unlocked,
  ready,
  onTarget,
  busy,
  conflict,
  hasActions,
  onConfirmPaper,
  onReset,
  change,
}: {
  result: ReviewResult;
  submissionLabel: string;
  group: string;
  draft: Draft;
  basis: readonly Point[];
  canCheckPaper: boolean;
  paper: boolean;
  unlocked: boolean;
  ready: boolean;
  onTarget: boolean;
  busy: boolean;
  conflict: boolean;
  hasActions: boolean;
  onConfirmPaper: (checked: boolean) => void;
  onReset: () => void;
  change: (update: Change) => void;
}) {
  const mastery = result.maxScore === 0;
  const adjusting = draft.mode === 'adjust';
  const editing = adjusting || draft.mode === 'manual';
  const manualParts = draft.mode === 'manual' && Boolean(result.partResults?.length);

  return (
    <>
      {canCheckPaper && (
        <section className="review-form">
          <h3>对照纸质原卷手判</h3>
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1 shrink-0"
              style={{ width: 16, height: 16, marginLeft: 0 }}
              checked={paper}
              disabled={!unlocked}
              onChange={(event) => onConfirmPaper(event.target.checked)}
            />
            <span>
              电子图暂不可用，我已核对纸质原卷上的班级、学生、页码和题号
              <strong className="block break-all">
                {group} · {submissionLabel} · 第 {draft.page} 页 · 第 {result.questionNo} 题
              </strong>
            </span>
          </label>
        </section>
      )}

      {editing && (
        <section className="review-form">
          <div className="review-between mb-2">
            <h3>{adjusting ? '逐项调整采分点' : mastery ? '手动裁定掌握情况' : '手动填写得分'}</h3>
            <button type="button" disabled={busy} onClick={onReset}>
              取消调整
            </button>
          </div>
          {mastery &&
            manualParts &&
            result.partResults?.map((part, index) => (
              <div className="review-point" key={part.partId || part.partNo}>
                <MathText text={part.partNo} />
                <i />
                <Select
                  aria-label={part.partNo + ' 掌握情况'}
                  value={draft.values[index] || 'review'}
                  disabled={!unlocked || (!ready && !paper)}
                  onChange={(event) => change({ index, value: event.target.value })}
                >
                  <option disabled value="review">
                    请选择
                  </option>
                  {[...masteryChoices, 'blank' as const].map((choice) => (
                    <option key={choice} value={choice}>
                      {masteryLabels[choice]}
                    </option>
                  ))}
                </Select>
              </div>
            ))}
          {!mastery &&
            (adjusting || manualParts) &&
            basis.map((point, index) => (
              <div key={index} className="review-point">
                <MathText text={point.label} />
                <i />
                <span>
                  <input
                    aria-label={point.label}
                    type="number"
                    step={manualParts ? '0.01' : '0.5'}
                    min={0}
                    max={point.max}
                    disabled={busy || !onTarget || (!ready && !paper)}
                    value={draft.values[index]}
                    onChange={(e) => change({ index, value: e.target.value })}
                  />{' '}
                  / {point.max} 分
                </span>
              </div>
            ))}
          {!mastery && !adjusting && (
            <label className="mt-2 flex items-center text-sm font-medium text-[var(--ink-primary)]">
              手填得分
              <input
                type="number"
                min={0}
                max={result.maxScore}
                step="0.01"
                disabled={busy}
                value={draft.score}
                onChange={(e) => change({ score: e.target.value })}
              />
              <span className="ml-1.5 text-[var(--ink-secondary)]">/ {result.maxScore} 分</span>
            </label>
          )}
          <textarea
            disabled={busy}
            aria-label="评语"
            placeholder="填写评语（可选）"
            value={draft.comment}
            onChange={(e) => change({ comment: e.target.value })}
          />
          <div className="flex flex-wrap gap-1.5">
            {['过程完整', '注意符号', '补全推导', '核对单位'].map((note) => (
              <button
                type="button"
                disabled={busy}
                key={note}
                onClick={() => change({ comment: [draft.comment, note].filter(Boolean).join('。') })}
              >
                {note}
              </button>
            ))}
          </div>
          {!hasActions && !busy && !conflict && (
            <p role="alert" className="mt-2 text-xs text-[var(--verdict-wrong)]">
              {mastery
                ? '请选择各小问的掌握情况。'
                : adjusting
                  ? '请按 0.5 分步进填写各项，合计不得超过满分。'
                  : result.partResults?.length
                    ? '请核对各小问得分，合计须与手填分相同。'
                    : '请填写有效分数，最多两位小数。'}
            </p>
          )}
        </section>
      )}
    </>
  );
}
