import { formatDateTime } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Button, Input } from '@/components/ui/primitives';

import { useMistakeDetail } from './useMistakeDetail';
import { MistakeHeader } from './MistakeHeader';
import { MistakeExamples } from './MistakeExamples';
import { MistakeActions } from './MistakeActions';

/** 清爽单页纸面排版详情组件（无框套框：原题与配图 → 典型学生错解抽样 → 标准解析与教师批注 → 备课讲评动作） */
export function MistakeDetailPane(props: Parameters<typeof useMistakeDetail>[0]) {
  const detail = useMistakeDetail(props);
  const {
    mistake, editing, noteLock, teacherNoteText, setTeacherNoteText, teacherNoteMutation,
  } = detail;
  return (
    <article
      data-slot="mistake-paper-sheet"
      className="mx-auto max-w-3xl rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
    >
      <MistakeHeader detail={detail} />
      <MistakeExamples detail={detail} />
      {/* 4. 标准解析与教师批注 */}
      {!editing && (
        <section className="p-5 space-y-4">
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
              标准解析与教师批注
            </h3>
            {mistake.analysisLatex.trim() ? (
              <div className="border-l-2 border-[var(--brand-border)] pl-3 text-xs leading-relaxed text-[var(--ink-primary)]">
                <MathText text={mistake.analysisLatex} />
              </div>
            ) : (
              <p className="text-xs text-[var(--ink-muted)]">
                暂无标准解析，可点击右上角「编辑」补充，或在下方添加课堂讲评批注。
              </p>
            )}
          </div>

          {mistake.corrections.length > 0 && (
            <div className="space-y-2 pt-1">
              <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                教师讲评批注（{mistake.corrections.length}）
              </p>
              <ol className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                {mistake.corrections.map((c, idx) => (
                  <li key={`${idx}-${c.createdAt}`} className="py-2.5 space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                      <span className="font-medium text-[var(--ink-secondary)]">批注 #{idx + 1}</span>
                      <span className="font-mono-data">{formatDateTime(c.createdAt)}</span>
                    </div>
                    {c.answer && (
                      <div className="text-[var(--ink-primary)]">
                        <MathText text={c.answer} />
                      </div>
                    )}
                    {c.note && <p className="text-[11px] text-[var(--ink-secondary)]">补充：{c.note}</p>}
                  </li>
                ))}
              </ol>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = teacherNoteText.trim();
              if (!trimmed || noteLock.lockedRef.current) return;
              noteLock.trigger(() => teacherNoteMutation.mutate(trimmed));
            }}
            className="no-print flex flex-wrap items-center gap-2 pt-1"
          >
            <Input
              value={teacherNoteText}
              disabled={teacherNoteMutation.isPending || noteLock.locked}
              onChange={(e) => setTeacherNoteText(e.target.value)}
              placeholder="补充课堂讲评批注或易错点提醒（支持 $LaTeX$）…"
              aria-label="添加教师讲评批注"
              className="h-8 max-sm:min-h-[40px] min-w-[200px] flex-1 sm:text-xs max-sm:text-[16px]"
            />
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={!teacherNoteText.trim() || teacherNoteMutation.isPending || noteLock.locked}
              loading={teacherNoteMutation.isPending}
              className="h-8 max-sm:min-h-[40px]"
            >
              保存批注
            </Button>
          </form>
        </section>
      )}

      <MistakeActions detail={detail} />
    </article>
  );
}
