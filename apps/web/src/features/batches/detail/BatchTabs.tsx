import { BarChart3, Grid3X3 } from 'lucide-react';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { BatchDetailTab, LoadedBatch } from './useBatchDetail';

export function BatchTabs({ detail }: {
  detail: LoadedBatch;
}) {
  const { activeTab, setActiveTab, assignmentDetail, assignmentReady, submissions } = detail;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="max-w-full overflow-x-auto">
        <SegmentedControl<BatchDetailTab>
          aria-label="批次视图切换"
          size="sm"
          value={activeTab}
          onValueChange={setActiveTab}
          className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
          options={[
            {
              value: 'submissions',
              label: assignmentReady
                ? `答卷与成绩（${assignmentDetail?.roster.length ?? submissions.length}）`
                : '答卷与成绩',
            },
            {
              value: 'matrix',
              label: (
                <span className="inline-flex items-center gap-1">
                  <Grid3X3 className="h-3.5 w-3.5 hidden sm:inline" />
                  全班作答矩阵
                </span>
              ),
            },
            {
              value: 'stats',
              label: (
                <span className="inline-flex items-center gap-1">
                  <BarChart3 className="h-3.5 w-3.5 hidden sm:inline" />
                  逐题平均分与共性错题
                </span>
              ),
            },
          ]}
        />
      </div>
    </div>
  );
}
