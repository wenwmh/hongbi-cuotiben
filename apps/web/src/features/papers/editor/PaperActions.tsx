import { Download, PenLine, RotateCw, ClipboardCheck, Code2, Camera, ChevronDown, BookOpenText } from 'lucide-react';
import { Badge, Button, Select } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function PaperActions({ model }: { model: PaperWorkspaceModel }) {
  const { isDocxOnly, hasVisualSourcePanel, guardDirtyAction } = model;
  const { layout, redraws, exportingFormat, extractTemplatesQuery, source } = model.data;
  const { extractPromptOptions, currentPaperTemplateId } = model.outlineState;
  const { updateTemplateMutation, indexMutation, retryMutation } = model.mutations;
  const { paper } = model;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {!isDocxOnly && (
        <div className="flex items-center gap-1.5">
          <BookOpenText className="hidden h-3.5 w-3.5 text-[var(--ink-muted)] sm:block" />
          <Select
            aria-label="试卷提取口径模板"
            size="sm"
            value={currentPaperTemplateId}
            options={extractPromptOptions}
            disabled={
              updateTemplateMutation.isPending ||
              retryMutation.isPending ||
              ['queued', 'extracting'].includes(paper.status)
            }
            onValueChange={(val) => {
              if (val === currentPaperTemplateId) return;
              updateTemplateMutation.mutate(val);
            }}
            className={cn('w-44 xl:min-w-[224px] max-sm:min-h-[40px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
          {extractTemplatesQuery.isError && (
            <Button
              size="sm"
              variant="ghost"
              className={cn('max-sm:min-h-[40px] text-[12px] text-[var(--verdict-wrong)]', SOLID_FOCUS_RING)}
              onClick={() => void extractTemplatesQuery.refetch()}
            >
              重试
            </Button>
          )}
        </div>
      )}
      {paper.status === 'done' && (
        <>
          {redraws.pending.length > 0 && (
            <Badge tone="neutral">配图重绘中… {redraws.pending.length}</Badge>
          )}
          {layout.switcher}
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            onClick={() => guardDirtyAction({ kind: 'open_photo_capture' })}
          >
            <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
            拍照录题
          </Button>
          {hasVisualSourcePanel && source.toggle}
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            onClick={() => guardDirtyAction({ kind: 'open_full_latex' })}
          >
            <Code2 className="h-3.5 w-3.5" />
            整卷源码
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="secondary"
                loading={Boolean(exportingFormat)}
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              >
                <Download className="h-3.5 w-3.5" />
                导出 / 更多
                <ChevronDown className="h-3 w-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuItem
                disabled={Boolean(exportingFormat)}
                onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: true })}
              >
                导出排版文件（含图和答案）
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={Boolean(exportingFormat)}
                onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'md', showAnswers: true })}
              >
                导出 Markdown（含图打包 / 卷末答案）
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={Boolean(exportingFormat)}
                onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: false })}
              >
                导出排版文件（仅试题）
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={Boolean(exportingFormat)}
                onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'json', showAnswers: true })}
              >
                导出结构化数据 (.json)
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={indexMutation.isPending}
                onSelect={() => indexMutation.mutate()}
                className="flex-col items-start gap-0.5 py-2"
              >
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)]">
                  <PenLine className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
                  {indexMutation.isPending ? '正在提交检索索引任务…' : '重建检索索引'}
                </span>
                <span className="text-[12px] font-normal leading-snug text-[var(--ink-muted)] whitespace-normal">
                  系统已自动建立检索索引，题库变更后可按需手动刷新
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => guardDirtyAction({ kind: 'navigate', to: `/batches?create=assignment&paperId=${encodeURIComponent(paper.id)}` })}
          >
            布置作业
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            onClick={() => guardDirtyAction({ kind: 'navigate', to: `/batches?paperId=${paper.id}` })}
          >
            <ClipboardCheck className="h-3.5 w-3.5" />
            用此卷阅卷
          </Button>
        </>
      )}
      {!isDocxOnly && (paper.status === 'failed' || paper.status === 'done') && (
        <Button
          size="sm"
          variant="ghost"
          title="按当前提取模板重新提取整卷"
          aria-label="重新提取整卷"
          className={cn('max-sm:min-h-[40px] max-sm:min-w-[40px]', SOLID_FOCUS_RING)}
          disabled={updateTemplateMutation.isPending}
          loading={retryMutation.isPending}
          onClick={() => guardDirtyAction({ kind: 'reextract_paper' })}
        >
          <RotateCw className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
