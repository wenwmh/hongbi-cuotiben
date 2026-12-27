import type { PartResult, ResultPatch, RubricItem, StepScoreItem } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { formatScore, getResultStatusMeta, getVerdictMeta } from '@/lib/format';
import type { ReviewChoice } from './CompactReviewEvidence';

type Result = EnrichedSubmissionResult & { recheckPartResults?: PartResult[] | null };
export type SpeedDecision = ReviewChoice | (ResultPatch & { partResults?: PartResult[] });

export interface Conflict {
  decision: SpeedDecision;
  rejectedAt: string;
  message: string;
  refreshedAt?: string;
  refreshFailed?: boolean;
}

function rubric(item: Result) {
  return item.paperQuestion?.rubric ?? item.draftQuestion?.rubric ?? [];
}

function structure(item: Result) {
  const steps = (list: StepScoreItem[] = []) => list.map(({ stepId, step, maxScore }) => [stepId, step, maxScore]);
  const parts = (list?: PartResult[] | null) => list?.map((p) => [p.partId, p.partNo, p.maxScore, steps(p.stepScores)]);
  return JSON.stringify([
    item.maxScore, rubric(item), item.paperQuestion?.parts?.map((p) => [p.id, p.partNo, p.maxScore, p.rubric]),
    steps(item.stepScores), parts(item.partResults), steps(item.recheck?.stepScores), parts(item.recheckPartResults),
  ]);
}

// resolveRecheck 提交的是选项而非分数。新版选项含义改变时，必须让教师重新裁定。
export function overwriteBlock(base: Result, latest: Result, conflict: Conflict): string {
  const { decision, rejectedAt, message } = conflict;
  if (Date.parse(latest.updatedAt) <= Date.parse(rejectedAt)) return message || '尚未读取到新版本，请刷新核对。';
  if (latest.status === 'regrading') return '本题正在重批，请稍后刷新。';
  if (typeof decision !== 'string' && decision.score !== undefined) {
    return decision.score > latest.maxScore ? '草稿超过最新满分，请按新满分重新判分。' : '';
  }
  if (typeof decision === 'string' && latest.recheck?.status !== 'pending') {
    return '这次复核已结束，请核对最新裁定。';
  }
  if (structure(base) !== structure(latest)) return '采分点或评分规则已变更，请采用最新裁定后重新判分。';
  const primaryChanged = base.score !== latest.score || base.verdict !== latest.verdict;
  const reviewContent = (item: Result) => JSON.stringify([
    item.stepScores, item.partResults, item.stepScoresOverridden, item.recheck?.status, item.recheck?.score,
    item.recheck?.verdict, item.recheck?.maxScore, item.recheck?.stepScores, item.recheck?.comment, item.recheckPartResults,
  ]);
  if ((decision !== 'recheck' && primaryChanged) || reviewContent(base) !== reviewContent(latest)) {
    return '原裁定或复核建议已变更，请采用最新裁定后重新选择。';
  }
  return '';
}

const recheckLabels = {
  pending: '复核待裁定', agreed: '复核一致', adopted_primary: '已采纳主审', adopted_recheck: '已采纳复核',
};

function Steps({ steps }: { steps: ResultPatch['stepScores'] }) {
  return steps?.map((s, index) => (
    <div key={index}>
      <MathText text={s.step} />　{formatScore(s.score)}/{formatScore(s.maxScore)}
      {s.note && <> · <MathText text={s.note} /></>}
    </div>
  ));
}

function Rubric({ points }: { points: RubricItem[] }) {
  return points.map((point) => (
    <div key={point.id}>
      采分点　<MathText text={point.step} /> {formatScore(point.points)} 分
      {point.rule && <> · <MathText text={point.rule} /></>}
    </div>
  ));
}

function Summary({ item, decision }: { item: Result; decision?: SpeedDecision }) {
  const patch = typeof decision === 'object' ? decision : undefined;
  const suggestion = decision === 'recheck' ? item.recheck : null;
  const parts = suggestion ? item.recheckPartResults : patch?.partResults ?? item.partResults;
  const steps = suggestion ? suggestion.stepScores : patch?.stepScores ?? item.stepScores;
  let score = suggestion ? suggestion.score : patch?.score ?? item.score;
  if (patch?.partResults) {
    score = patch.partResults.some((p) => p.score === null)
      ? null : patch.partResults.reduce((sum, p) => sum + (p.score ?? 0), 0);
  } else if (patch?.stepScores) {
    score = patch.stepScores.reduce((sum, s) => sum + s.score, 0);
  }
  let action = '逐项裁定';
  if (decision === 'primary') action = '采纳主审';
  if (decision === 'recheck') action = '采纳复核';
  if (patch?.status) action = '确认主审';
  if (patch?.score !== undefined) action = '仅改总分';
  const status = item.recheck ? recheckLabels[item.recheck.status] : '无复核';
  const comment = suggestion?.comment || item.comment;
  return (
    <section aria-label={decision ? '本地待保存草稿' : '服务器最新裁定'}
      className="space-y-1 break-words border-t border-[var(--border-default)] py-2 tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 font-semibold text-[var(--brand)]">
        <span>{decision ? '本地待保存草稿' : '服务器最新裁定'}</span>
        <span className="text-base">{formatScore(score)} / {formatScore(item.maxScore)} 分</span>
      </div>
      {decision && <p className="font-medium">{action}</p>}
      <p className="text-[var(--ink-secondary)]">
        {decision && '原裁定 · '}{getResultStatusMeta(item.status).label} · {getVerdictMeta(item.verdict).label} · {status}
      </p>
      <Steps steps={steps} />
      {parts?.map((part, index) => (
        <div key={index}>
          小问 {part.partNo}　{formatScore(part.score)}/{formatScore(part.maxScore)}
          <Steps steps={part.stepScores} />
          {part.comment && <MathText text={part.comment} />}
        </div>
      ))}
      <Rubric points={rubric(item)} />
      {item.paperQuestion?.parts?.map((part) => !!part.rubric?.length && (
        <div key={part.id}>小问 {part.partNo}<Rubric points={part.rubric} /></div>
      ))}
      {comment && <div>{decision && !suggestion?.comment ? '原评语' : '评语'}　<MathText text={comment} /></div>}
      {item.recheck?.status === 'pending' && !suggestion && (
        <div>复核建议 {formatScore(item.recheck.score)} 分
          {item.recheck.comment && <> · <MathText text={item.recheck.comment} /></>}
          <Steps steps={item.recheck.stepScores} />
        </div>
      )}
    </section>
  );
}

export function SpeedGraderConflict({ base, latest, conflict, blocked }: {
  base: Result;
  latest?: Result;
  conflict: Conflict;
  blocked: string;
}) {
  return (
    <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-white px-3 pt-3 text-xs leading-relaxed text-[#12161F]">
      <p role="alert" className="font-semibold text-[var(--verdict-wrong)]">
        {conflict.refreshFailed ? '读取最新裁定失败，草稿已保留。' : latest
          ? '保存冲突，请核对两份裁定。' : '保存冲突，正在读取最新裁定…'}
      </p>
      {latest && <Summary item={latest} />}
      <Summary item={base} decision={conflict.decision} />
      {!blocked && latest?.recheck?.status === 'pending' && typeof conflict.decision !== 'string' && (
        <p className="pb-3 text-[var(--verdict-wrong)]">覆盖保存将结束当前复核。</p>
      )}
      {blocked && <p className="pb-3 text-[var(--verdict-wrong)]">{blocked}</p>}
    </div>
  );
}
