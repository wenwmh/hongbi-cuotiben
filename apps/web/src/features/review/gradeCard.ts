import { useQueryClient } from '@tanstack/react-query';
import type { QuestionResult } from '@hongbi/schema';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';

type ResultItem = EnrichedSubmissionResult;
export interface GradeWrite {
  targetSubmissionId: string;
  targetResultId: string;
  questionNo: string;
}

export type GradeSaved = (write: GradeWrite, order: number, label: string, token: string | null, undoLabel: string) => void;

// React 重绘前也要拦截同一题的重复保存（如失焦后立即点击判分或按快捷键）。
export function isResultSaving(client: ReturnType<typeof useQueryClient>, submissionId: string, resultId: string) {
  return client.isMutating({
    mutationKey: ['grade-result', submissionId],
    predicate: (mutation) => (mutation.state.variables as GradeWrite).targetResultId === resultId,
  }) > 0;
}

export interface SplitPartDraft {
  questionNo: string;
  maxScore: string;
  score: string;
  comment: string;
}

export function defaultSplitParts(item: ResultItem): SplitPartDraft[] {
  const half1 = Math.floor((item.maxScore / 2) * 2) / 2;
  const half2 = Math.max(0, Number((item.maxScore - half1).toFixed(2)));
  const base = item.questionNo.replace(/[（(]\d+[)）]$/, '');
  return [
    { questionNo: `${base}(1)`, maxScore: String(half1 || 1), score: '', comment: '' },
    { questionNo: `${base}(2)`, maxScore: String(half2 || 1), score: '', comment: '' },
  ];
}

export interface GradeCardProps {
  batchId?: string;
  item: ResultItem;
  nextItem: ResultItem | null;
  selected: boolean;
  lesson?: { reason?: string; openLesson: () => void };
  compact: boolean;
  actionHost: HTMLElement | null;
  advance: boolean;
  currentPage: number;
  aiCallScope: 'whole_paper' | 'single_regrade';
  regradingPending: boolean;
  undoPendingExternal: boolean;
  savePending: boolean;
  submissionDone: boolean;
  submissionPageCount?: number;
  activeRegionIndex?: number | null;
  deletingRegionIndex?: number | null;
  onSelect: () => void;
  onJumpPage: (page: number) => void;
  onAfterReview: (itemId: string, targetSubmissionId: string, includeDisputes?: boolean) => void;
  onRegisterRestorer: (resultId: string, fn: ((restored: QuestionResult) => void) | null) => void;
  onBeginSave: (write: GradeWrite) => Promise<number>;
  onGradeSaved: GradeSaved;
  onQuickRegrade: (item: ResultItem) => void;
  onOpenCustomRegrade?: (item: ResultItem) => void;
  onOpenCalibrate?: (item: ResultItem) => void;
  onRequestSplit: (item: ResultItem) => void;
  onRequestMergeWithNext: (first: ResultItem, second: ResultItem) => void;
  onRequestDelete: (item: ResultItem) => void;
  onRequestRecropSlice?: (item: ResultItem) => void;
  onRequestRecropReplaceAll?: (item: ResultItem) => void;
  onSelectRegion?: (item: ResultItem, regionIndex: number, page: number) => void;
  onDeleteRegion?: (item: ResultItem, regionIndex: number) => void;
  onDirtyChange?: (resultId: string, dirty: boolean) => void;
}
