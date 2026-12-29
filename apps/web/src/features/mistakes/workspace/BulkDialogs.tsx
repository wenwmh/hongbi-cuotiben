import { useNavigate } from 'react-router-dom';
import { AssemblePaperModal } from '@/components/AssemblePaperModal';
import { useToast } from '@/app/providers';
import { MistakeBulkDeleteDialog } from '../MistakeBulkBar';
import type { useMistakeSelection } from './useMistakeSelection';

export function BulkDialogs({ selection }: {
  selection: ReturnType<typeof useMistakeSelection>;
}) {
  const { push } = useToast();
  const navigate = useNavigate();
  const { assembleOpen, setAssembleOpen, setCheckedIds, bulkDelete, assembleCandidatesFromChecked } = selection;
  return (
    <>
      <AssemblePaperModal
        open={assembleOpen}
        onOpenChange={setAssembleOpen}
        items={assembleCandidatesFromChecked}
        defaultTitle={`班级高频错题巩固卷（${assembleCandidatesFromChecked.length} 题）`}
        onAssembled={(res) => {
          setCheckedIds(new Set());
          push(`已生成「${res.paper.title}」（共 ${res.questions.length} 题）`, 'success', {
            action: {
              label: '编辑试卷',
              onClick: () => navigate(`/papers/${res.paper.id}`),
            },
          });
        }}
      />

      {/* 批量删除二次确认 */}
      <MistakeBulkDeleteDialog bulkDelete={bulkDelete} />
    </>
  );
}
