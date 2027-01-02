import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { requestJson } from '@/lib/api';
import { PaperBuilder } from '../paper-builder/PaperBuilder';
import { isAssemblablePoolQuestion, type BankQuestion } from './catalog';
import type { BankState } from './useBank';

async function loadDetails(rows: BankQuestion[], signal: AbortSignal) {
  const { items } = await requestJson<{ items: BankQuestion[] }>('/questions/details', {
    method: 'POST',
    body: JSON.stringify({ questionIds: rows.map((q) => q.id) }),
    signal,
  });
  if (items.length !== rows.length || items.some((q, i) =>
    q.id !== rows[i].id || q.updatedAt !== rows[i].updatedAt || !isAssemblablePoolQuestion(q)
  )) {
    throw new Error('所选题目已更新，请返回题库核对试题篮。');
  }
  return items;
}

export function BuilderRoute({ bank }: { bank: BankState }) {
  const { restoring, ready, manage, page, all, setBuilding } = bank;
  const pending = restoring && !page.isError && !all.isError;
  const busy = ready.some((q) => manage.batch.busy(q.id));
  if (pending || busy) return <p role="status">正在核对试题篮…</p>;
  if (restoring || !ready.length || ready.length > 200) {
    return (
      <section className="hb-work hb-stack">
        <h1>组卷中心</h1>
        <p>{restoring ? '试题篮读取失败，请返回题库重试。'
          : ready.length > 200 ? '一张试卷最多 200 题，请减少选题。' : '请先在题库选择可组卷的试题。'}</p>
        <button className="hb-link" onClick={() => setBuilding(false)}>返回题库继续选题</button>
      </section>
    );
  }
  return <BuilderSession bank={bank} />;
}

function BuilderSession({ bank }: { bank: BankState }) {
  // 固定进入时的题目版本，后台目录刷新不覆盖教师正在调整的试卷。
  const [rows] = useState<BankQuestion[]>(bank.ready);
  const needsDetails = rows.some((q) => q.summary);
  const details = useQuery({
    queryKey: ['builder-question-details', rows.map((q) => [q.id, q.updatedAt])],
    queryFn: async ({ signal }) => {
      try {
        return await loadDetails(rows, signal);
      } catch (error) {
        if (!signal.aborted) void bank.client.invalidateQueries({ queryKey: ['pool-questions'] });
        throw error;
      }
    },
    enabled: needsDetails,
    staleTime: Infinity,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const back = () => {
    bank.setBuilding(false);
    bank.resetFocus();
  };
  if (needsDetails && !details.data) {
    return (
      <div className="hb-work hb-stack">
        {details.error ? <p role="alert">{details.error.message}</p> : <p role="status">正在读取题目…</p>}
        <button className="hb-link" onClick={back}>返回题库继续选题</button>
      </div>
    );
  }

  return (
    <PaperBuilder
      initial={details.data ?? rows}
      back={back}
      onCommitted={bank.clearReady}
      onSelectionChange={(questions) => {
        const skipped = bank.selected.filter((q) => !isAssemblablePoolQuestion(q));
        bank.setSelectedMap(new Map([...questions, ...skipped].map((q) => [q.id, q])));
      }}
    />
  );
}
