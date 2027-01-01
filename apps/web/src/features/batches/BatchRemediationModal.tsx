import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canonicalQuestionSlotNo, type BatchDetail, type PaperQuestion } from '@hongbi/schema';
import { ArrowDown, ArrowUp, Printer, Trash2 } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { Select, Button, Input, ModalDialog, buttonVariants } from '@/components/ui/primitives';
import { WorksheetPrintBody, type PrintableWorksheetItem } from '@/features/mistakes/WorksheetPrintBody';
import { api, ApiError, WECHAT_DOWNLOAD_GUIDE, type AssemblePaperResponse, type BatchQuestionStatSample } from '@/lib/api';
import { formatPercent, formatQuestionHeading } from '@/lib/format';
import { paperExportApi, type WorksheetExportFormat } from '@/lib/paperExportApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import type { BatchRemediation } from './BatchDetailPage';

function pickRemediationResultId(samples?: BatchQuestionStatSample[]): string | undefined {
  const settled = (samples ?? []).filter(
    (s) => (s.status == null || s.status === 'ok') && s.score != null && s.verdict !== 'review' && s.resultId?.trim(),
  );
  const lost = settled.find(
    (s) => s.verdict === 'wrong' || s.verdict === 'partial' || s.verdict === 'blank' || (s.maxScore > 0 && s.score! < s.maxScore),
  );
  return (lost ?? settled[0])?.resultId?.trim();
}

function paperItem(question: PaperQuestion): PrintableWorksheetItem {
  return {
    ...question,
    key: question.id,
    title: `${question.maxScore} 分`,
    figureImageUrl: question.figureImageKey
      ? api.paperQuestionFigureUrl(question.paperId, question.id, question.figureImageKey)
      : null,
  };
}

export function BatchRemediationModal({
  batch,
  remediation,
  className,
}: {
  batch: BatchDetail;
  remediation: BatchRemediation;
  className?: string;
}) {
  const { keys, selected, defaultCount, setKeys } = remediation;
  const [title, setTitle] = useState(() => `${batch.title.slice(0, 151)} · 二次巩固练习`);
  const [includeAnswers, setIncludeAnswers] = useState(false);
  const [format, setFormat] = useState<WorksheetExportFormat>('md_zip');
  const [assembled, setAssembled] = useState<AssemblePaperResponse>();
  const [error, setError] = useState('');
  const lock = useSubmitLock();
  const queryClient = useQueryClient();
  const classes = useQuery({
    queryKey: ['classes', 'remediation', batch.id],
    queryFn: api.listClasses,
    enabled: Boolean(batch.classId && !className),
    retry: false,
  });
  const classLabel = className || classes.data?.find((c) => c.id === batch.classId)?.name;
  const paper = useQuery({
    queryKey: ['paper', batch.paperId],
    queryFn: () => api.getPaper(batch.paperId!),
    enabled: Boolean(batch.paperId && !assembled),
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const loading = Boolean(batch.paperId && !assembled && paper.isFetching);
  const questions = new Map(paper.data?.questions.map((q) => [q.id, q]));
  const drafts = new Map(batch.draftStandard?.questions.map((q) => [canonicalQuestionSlotNo(q.no), q]));
  const rows = selected.map((row) => {
    const question = row.paperQuestionId ? questions.get(row.paperQuestionId) : undefined;
    const draft = batch.paperId ? undefined : drafts.get(canonicalQuestionSlotNo(row.questionNo));
    const resultId = pickRemediationResultId(row.samples);
    const item = question ? paperItem(question) : {
      key: row.key,
      title: `原卷${formatQuestionHeading(row.questionNo)}`,
      stemLatex: draft?.stemLatex || row.stemLatex || '',
      figureSvg: row.figureSvg,
      answerLatex: draft?.answerLatex || row.referenceAnswerLatex,
      analysisLatex: draft?.analysisLatex,
    };
    return { row, question, resultId, item };
  });
  // 缺少任一题的题库关联时，整份题单按批改记录导出，保留老师排好的顺序。
  const items = rows.flatMap(({ question }, index) => {
    if (!question?.questionId?.trim()) return [];
    const overrides = question.parts?.map((part) => [part.id, part.maxScore]);
    return [{
      questionId: question.questionId,
      no: String(index + 1),
      maxScore: question.maxScore,
      partScoresOverride: overrides?.length ? Object.fromEntries(overrides) : undefined,
    }];
  });
  const canAssemble = Boolean(batch.paperId && !paper.isError && items.length === rows.length);
  const direct = !assembled && !loading && !canAssemble;
  const available = rows.flatMap(({ resultId, item }) => resultId ? [{ resultId, item }] : []);
  const printItems = assembled ? assembled.questions.map(paperItem) : available.map(({ item }) => item);
  const printable = Boolean(
    (direct || assembled) && printItems.length && printItems.every((item) => item.stemLatex?.trim()),
  );
  const count = assembled ? assembled.questions.length : direct ? available.length : keys.length;
  const disabled = loading || lock.locked || !title.trim() || !count || count > 200;
  const version = includeAnswers ? '含答案练习卷' : '无答案练习卷';

  useEffect(() => {
    if (!printable) return;
    document.body.classList.add('hb-printing-worksheet');
    return () => document.body.classList.remove('hb-printing-worksheet');
  }, [printable]);

  function move(index: number, delta: -1 | 1) {
    const next = [...keys];
    const target = index + delta;
    [next[index], next[target]] = [next[target], next[index]];
    setKeys(next);
  }

  async function generate() {
    setError('');
    try {
      if (assembled) {
        await paperExportApi.downloadPaperExport(assembled.paper.id, format, title.trim(), {
          showAnswers: includeAnswers,
        });
      } else if (canAssemble) {
        const result = await api.assemblePaper({
          title: title.trim(),
          subject: paper.data?.subject ?? batch.paper?.subject ?? '',
          items,
        });
        setAssembled(result);
        for (const key of ['papers', 'pool-questions', 'question-references']) {
          void queryClient.invalidateQueries({ queryKey: [key] });
        }
      } else {
        // 服务端附答案时默认也会附代表学生的错解，班级练习只需要标准答案与解析。
        const payload = {
          title: title.trim(),
          format,
          includeAnswers,
          includeStudentWrong: false,
          questionResultIds: available.map(({ resultId }) => resultId),
        };
        await paperExportApi.downloadWorksheetExport(payload);
      }
    } catch (cause) {
      const message = assembled || direct ? '导出失败，请检查网络后重试。' : '组卷失败，请核对原卷题目后重试。';
      const businessError = cause instanceof ApiError && cause.status >= 400 && cause.status < 500
        && /\p{Script=Han}/u.test(cause.message) && !/HTTP \d{3}/i.test(cause.message);
      setError(cause instanceof Error && (businessError || cause.message === WECHAT_DOWNLOAD_GUIDE) ? cause.message : message);
    }
  }

  const assignment = new URLSearchParams({ paperId: assembled?.paper.id ?? '', create: 'assignment' });
  if (batch.classId) assignment.set('classId', batch.classId);

  return (
    <ModalDialog
      open
      onClose={() => remediation.setOpen(false)}
      preventClose={lock.locked}
      title={assembled ? '已生成二次巩固练习卷' : '确认二练题单'}
      description={`${batch.title}${classLabel ? ` · ${classLabel}` : ''}`}
      widthClass="max-w-2xl break-words"
      footer={
        <>
          {assembled && (
            <>
              <Link className={buttonVariants({ variant: 'ghost' })} to={`/papers/${assembled.paper.id}`}>
                去校对与微调
              </Link>
              <Link className={buttonVariants({ variant: 'secondary' })} to={`/batches?${assignment}`}>
                直接布置为班级作业
              </Link>
            </>
          )}
          {(direct || assembled) && (
            <Button variant="secondary" disabled={disabled || !printable} onClick={() => window.print()}>
              <Printer className="h-4 w-4" />
              打印{version}
            </Button>
          )}
          <Button
            variant="primary"
            disabled={disabled}
            loading={loading || lock.locked}
            onClick={() => void lock.run(generate)}
          >
            {assembled || direct ? `导出${version}` : '生成巩固练习卷'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-[13px] text-[var(--ink-secondary)]">
        <label className="block space-y-1.5">
          <span>练习卷名称</span>
          <Input value={title} maxLength={160} disabled={lock.locked || !!assembled}
            onChange={(event) => setTitle(event.target.value)} />
        </label>
        {assembled ? (
          <p role="status">已保存到题库，共 {count} 题。进入布置表单后，可核对班级与作业要求。</p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--ink-primary)]">已选 {keys.length} 题</span>
              <Button size="sm" variant="secondary" disabled={lock.locked}
                onClick={() => remediation.selectTop(defaultCount)}>
                恢复失分率前 {defaultCount} 题
              </Button>
            </div>
            {loading && <p role="status">正在核对原卷题目…</p>}
            {direct && batch.paperId && (
              <div role="status" className="rounded-[4px] bg-[var(--bg-subtle)] p-3">
                {paper.isError ? '暂时无法读取原卷。' : '部分题目未关联题库，移除这些题目后可组卷。'}
                {available.length > 0 && `可按批改记录导出 ${available.length} 题。`}
                {paper.isError && <Button size="sm" variant="ghost" onClick={() => void paper.refetch()}>重新读取</Button>}
              </div>
            )}
            {keys.length === 0 && <p>题单已清空，可恢复预选题目或返回讲评继续选题。</p>}
            <ol aria-label="二练题目" className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)]">
              {rows.map(({ row, item, question, resultId }, index) => {
                const heading = formatQuestionHeading(row.questionNo);
                return (
                  <li key={row.key} className="flex flex-wrap items-center gap-2 py-3">
                    <div className="min-w-0 flex-1 basis-52 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-3 text-xs">
                        <strong className="text-[13px] text-[var(--ink-primary)]">{heading}</strong>
                        <span className="font-mono-data">
                          失分率 {formatPercent(row.errorRate)} · {row.wrongCount ?? Math.round(row.errorRate * row.count)} / {row.count} 人
                        </span>
                      </div>
                      <div className="line-clamp-2 break-words">
                        {item.stemLatex ? <MathText text={item.stemLatex} /> : '暂无题干预览'}
                      </div>
                      {direct && batch.paperId && !paper.isError && !question?.questionId?.trim() && (
                        <p className="text-xs">原卷中未找到对应的题库题目</p>
                      )}
                      {direct && !resultId && <p className="text-xs text-[var(--verdict-wrong)]">{row.samples?.some((s) => s.resultId?.trim()) ? '样本尚未核清，请先完成复核，打印和导出时将跳过' : '缺少可用批改记录，打印和导出时将跳过'}</p>}
                    </div>
                    <div className="flex items-center gap-1">
                      <Button size="sm" variant="ghost" aria-label={`上移${heading}`}
                        disabled={lock.locked || index === 0} onClick={() => move(index, -1)}>
                        <ArrowUp className="h-4 w-4" />
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`下移${heading}`}
                        disabled={lock.locked || index === keys.length - 1} onClick={() => move(index, 1)}>
                        <ArrowDown className="h-4 w-4" />
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`删除${heading}`}
                        disabled={lock.locked} onClick={() => remediation.toggle(row.key)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ol>
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" checked={includeAnswers} disabled={lock.locked}
              onChange={(e) => setIncludeAnswers(e.target.checked)} className="h-4 w-4 accent-[var(--brand)]" />
            附卷末答案与解析
          </label>
          {direct || assembled ? (
            <Select aria-label="导出格式" value={format} disabled={lock.locked}
              onChange={(e) => setFormat(e.target.value as WorksheetExportFormat)}
              className="h-8 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2">
              <option value="md_zip">Markdown 压缩包</option>
              <option value="tex_zip">LaTeX 压缩包</option>
            </Select>
          ) : <span className="text-xs">{includeAnswers ? '打印与导出时附答案' : '默认无答案题面'}</span>}
        </div>
        {direct && count > 0 && !printable && <p>部分题干预览不完整，请导出后核对并打印。</p>}
        {count > 200 && <p role="alert">一次最多选择 200 题，请删减后再试。</p>}
        {!title.trim() && <p role="alert">请填写练习卷名称。</p>}
        {error && <p role="alert" className="text-[var(--verdict-wrong)]">{error}</p>}
      </div>
      {printable && createPortal(
        <div className="print-only-worksheet" aria-hidden="true">
          <style>{'@media print { body.hb-printing-worksheet > :not(.print-only-worksheet) { display: none !important; } }'}</style>
          <WorksheetPrintBody
            isPrintPortal
            heading={title.trim()}
            subtitle={`共 ${printItems.length} 题 · 姓名：____________ · 日期：____________`}
            items={printItems}
            includeAnswers={includeAnswers}
          />
        </div>,
        document.body,
      )}
    </ModalDialog>
  );
}
