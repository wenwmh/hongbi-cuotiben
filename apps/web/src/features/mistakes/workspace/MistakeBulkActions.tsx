import { useToast } from '@/app/providers';
import { MistakeBulkBar } from '../MistakeBulkBar';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSelection } from './useMistakeSelection';
import type { useMistakeWorksheet } from './useMistakeWorksheet';

export function MistakeBulkActions({ filters, selection, worksheet }: {
  filters: ReturnType<typeof useMistakeFilters>;
  selection: ReturnType<typeof useMistakeSelection>;
  worksheet: ReturnType<typeof useMistakeWorksheet>;
}) {
  const { push } = useToast();
  const { topics } = filters;
  const {
    setAssembleOpen, setCheckedIds, bulkTopicId, setBulkTopicId, bulkMutation,
    visibleCheckedMemberIds, visibleCheckedTargets, bulkDelete, assembleCandidatesFromChecked,
    skippedWithoutQuestionIdCount,
  } = selection;
  const { setPrintOpen } = worksheet;
  return (
    <MistakeBulkBar
      visibleCheckedTargets={visibleCheckedTargets}
      bulkDelete={bulkDelete}
      topics={topics}
      bulkTopicId={bulkTopicId}
      onBulkTopicIdChange={setBulkTopicId}
      topicPending={bulkMutation.isPending}
      onApplyTopic={() =>
        bulkTopicId &&
        bulkMutation.mutate({
          ids: visibleCheckedMemberIds,
          action: 'add_topic',
          topicId: bulkTopicId,
        })
      }
      onAssemble={() => {
        if (assembleCandidatesFromChecked.length === 0) {
          push('所选错题还未关联题库原题，可点击「出练习卷」直接打印或先匹配原题', 'info');
          return;
        }
        if (skippedWithoutQuestionIdCount > 0) {
          push(
            `已跳过 ${skippedWithoutQuestionIdCount} 条未关联题库的历史错题，其余题目已加入组卷清单`,
            'info',
          );
        }
        setAssembleOpen(true);
      }}
      onOpenPrint={() => setPrintOpen(true)}
      onClearSelection={() => setCheckedIds(new Set())}
    />
  );
}
