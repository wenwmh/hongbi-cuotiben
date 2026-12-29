import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Question } from './Question';
import type { BankQuestion } from './catalog';
import type { BankState } from './useBank';

function detailQuery(q: BankQuestion) {
  return {
    queryKey: ['question-references', q.id, q.updatedAt],
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getPoolQuestion(q.id, signal),
    staleTime: 60_000,
  };
}

export function useQuestionDetail(push: BankState['push']) {
  const client = useQueryClient();
  return async (row: BankQuestion, open: (question: BankQuestion) => void) => {
    try {
      open(await client.fetchQuery(detailQuery(row)));
    } catch (error) {
      push((error as Error).message, 'error');
    }
  };
}

export function AnswerPreview({ question }: { question: BankQuestion }) {
  const detail = useQuery(detailQuery(question));
  if (detail.data) return <Question q={detail.data} answers />;
  return (
    <>
      <Question q={question} />
      {detail.isError ? (
        <button className="hb-link" onClick={() => void detail.refetch()}>解析读取失败，重试</button>
      ) : <p role="status">正在读取解析…</p>}
    </>
  );
}
