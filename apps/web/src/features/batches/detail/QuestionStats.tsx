import { RotateCw, Presentation } from 'lucide-react';
import { Button, Card, Spinner } from '@/components/ui/primitives';
import { QuestionStatsRow } from './QuestionStatsRow';
import type { useCalibration } from './useCalibration';
import type { useBatchLecture } from './useBatchLecture';
import type { LoadedBatch } from './useBatchDetail';

export function QuestionStats({ detail, calibration, lecture }: {
  detail: LoadedBatch;
  calibration: ReturnType<typeof useCalibration>;
  lecture: ReturnType<typeof useBatchLecture>;
}) {
  const { statsQuery, remediation } = detail;
  const { setLectureOpen, setLectureInitialKey } = lecture;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
            班级逐题错率与讲评清单
          </h3>
          <p className="text-xs text-[var(--ink-muted)]">
            按失分率从高到低排序，点击任意题号展开对比，或直接进入大屏课堂讲评
          </p>
        </div>
        <Button
          size="sm"
          variant="brand"
          disabled={!(statsQuery.data?.length)}
          onClick={() => {
            setLectureInitialKey(null);
            setLectureOpen(true);
          }}
        >
          <Presentation className="h-3.5 w-3.5" />
          进入课堂讲评模式
        </Button>
      </div>
      {statsQuery.isLoading ? (
        <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
          <Spinner className="mr-2" />
          正在汇总逐题数据…
        </div>
      ) : statsQuery.isError ? (
        <div className="flex flex-col items-center justify-center gap-2.5 p-6 text-center text-xs text-[var(--verdict-wrong)]">
          <p>加载统计失败：{(statsQuery.error as Error).message}</p>
          <Button size="sm" variant="secondary" onClick={() => void statsQuery.refetch()}>
            <RotateCw className="h-3.5 w-3.5" />
            重新加载
          </Button>
        </div>
      ) : !(statsQuery.data?.length) ? (
        <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
          尚无已完成批改的答卷统计数据。
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-xs font-medium text-[var(--ink-secondary)]">
              <tr>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">题号（点击展开全班对比）</th>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">题源</th>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">已批人数</th>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">均分 / 掌握度</th>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">失分率</th>
                <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">高频错因分布</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">课堂讲评与校准</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-default)]">
              {remediation.ranked.map((row) => (
                <QuestionStatsRow key={row.key} detail={detail} calibration={calibration} lecture={lecture} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
