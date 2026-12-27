import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PaperQuestion, StudentAssignmentQuestionSnapshot, StructuredOption } from '@hongbi/schema';
import { Switch } from '@/components/ui/controls';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { formatDateTime, isMathVectorFigureKind } from '@/lib/format';
import { StudentSnapshotQuestions } from '../student/StudentSnapshotQuestions';

export function AssignmentContent({ paperId, include, onChange }: {
  paperId: string;
  include: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <section className="space-y-2 border-t border-[var(--border-default)] pt-3 text-sm">
      <h3 className="font-semibold">发给学生的题目内容</h3>
      {paperId && (
        <label className="flex items-center justify-between gap-3">
          附带无答案在线题面快照
          <Switch checked={include} onCheckedChange={onChange} aria-label="附带无答案在线题面快照" />
        </label>
      )}
      <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
        {paperId && include
          ? '学生无需额外文件即可在线读题。发布后题面固定，后续题库编辑不会改变本次作业。快照不含标准答案与解析。'
          : '仅纸质发题说明 / 补充附件。请在作业说明中写明题目来源。'}
      </p>
    </section>
  );
}

export function AssignmentGradingHeading() {
  return (
    <div className="border-t border-[var(--border-default)] pt-3">
      <h3 className="text-sm font-semibold">AI 阅卷评分依据</h3>
      <p className="mt-1 text-xs text-[var(--ink-muted)]">关联试卷的标准答案与采分点仅用于后台自动批改，对学生不可见。</p>
    </div>
  );
}

function previewQuestion(q: PaperQuestion, index: number): StudentAssignmentQuestionSnapshot {
  const kind = q.figureKind ?? 'none';
  const choices = (options?: StructuredOption[], partId?: string) =>
    options?.map(({ key, contentLatex, figureSvg, figureImageKey }) => ({
      key, label: key, text: contentLatex, figureSvg: figureSvg ?? null,
      figureImageUrl: figureImageKey
        ? api.paperQuestionOptionFigureUrl(q.paperId, q.id, key, figureImageKey, partId)
        : null,
    })) ?? [];
  const imageUrl = (item: { figureImageKey?: string | null; figureImageUrl?: string | null }) =>
    item.figureImageUrl ?? (item.figureImageKey?.startsWith('/api/') ? item.figureImageKey : null);
  return {
    index, no: q.no, orderIndex: q.orderIndex, stemLatex: q.stemLatex,
    optionsJson: q.optionsJson ?? [], structuredOptions: choices(q.structuredOptions),
    optionLayout: q.optionLayout ?? 'auto', figureKind: kind, figureSvg: q.figureSvg ?? null,
    figureImageUrl: imageUrl(q) ?? (q.figureImageKey ? api.paperQuestionFigureUrl(q.paperId, q.id, q.figureImageKey) : null),
    parts: q.parts?.map((part) => ({
      id: part.id, no: part.partNo, stemLatex: part.stemLatex,
      optionsJson: part.optionsJson ?? [],
      figureKind: isMathVectorFigureKind(kind) && (part.figureImageKey || part.structuredOptions?.some((o) => o.figureImageKey))
        ? kind : part.figureKind ?? 'none',
      optionLayout: part.optionLayout ?? 'auto', structuredOptions: choices(part.structuredOptions, part.id),
      figureSvg: part.figureSvg ?? null,
      figureImageUrl: imageUrl(part) ?? (part.figureImageKey
        ? api.paperQuestionPartFigureUrl(q.paperId, q.id, part.id, part.figureImageKey)
        : null),
    })) ?? [],
  };
}

interface PreviewProps {
  title: string;
  description: string;
  paperId: string;
  attachments: File[];
  due: string;
  allowResubmit: boolean;
}

export function AssignmentStudentPreview({ title, description, paperId, attachments, due, allowResubmit }: PreviewProps) {
  const [open, setOpen] = useState(false);
  const paper = useQuery({
    queryKey: ['paper', paperId],
    enabled: open && Boolean(paperId),
    queryFn: () => api.getPaper(paperId),
    select: (data) => data.questions.map(previewQuestion),
  });
  return (
    <>
      <Button type="button" variant="secondary" onClick={() => setOpen(true)}>预览学生视角</Button>
      <ModalDialog open={open} onOpenChange={setOpen} title="学生视角 · 交卷前" widthClass={paperId ? 'max-w-4xl' : 'max-w-xl'}>
        <div className={paperId ? 'grid items-start gap-5 md:grid-cols-[16rem_minmax(0,1fr)]' : undefined}>
          {paperId && (
            <aside aria-label="发布范围" className="space-y-4 rounded-[6px] bg-[var(--bg-subtle)] p-4 text-sm">
              <div>
                <h3 className="font-semibold">发给学生的题目内容</h3>
                <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                  在线题面快照{attachments.length > 0 && `及 ${attachments.length} 份附件`}，发布后题面固定。
                </p>
              </div>
              <AssignmentGradingHeading />
              <p className="font-semibold text-[var(--brand)]">标准答案与解析已隐藏</p>
            </aside>
          )}
          <article className="space-y-4 text-sm [overflow-wrap:anywhere]">
            <h2 className="text-lg font-semibold">{title.trim() || '未填写作业标题'}</h2>
            <p>{due ? '截止 ' + formatDateTime(due) : '不限截止时间'} · {allowResubmit ? '批改前允许修改重交' : '仅限提交一次'}</p>
            {description && <p className="whitespace-pre-wrap">{description}</p>}
            {attachments.length > 0 && (
              <section>
                <h3 className="font-semibold">老师附件（{attachments.length}）</h3>
                {attachments.map((file, index) => <p key={index}>{file.name}</p>)}
              </section>
            )}
            {paperId && (
              <>
                {paper.isError && (
                  <Button type="button" variant="secondary" onClick={() => void paper.refetch()}>题面加载失败，重试</Button>
                )}
                {paper.isPending && <p>正在加载题面…</p>}
                {paper.isSuccess && (paper.data.length
                  ? <StudentSnapshotQuestions questions={paper.data} />
                  : <p>试卷暂无题目</p>)}
              </>
            )}
          </article>
        </div>
      </ModalDialog>
    </>
  );
}
