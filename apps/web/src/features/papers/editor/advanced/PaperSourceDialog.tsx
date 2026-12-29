import { Download, Copy, Check } from 'lucide-react';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../../paper-builder/editorFocus';
import type { PaperWorkspaceModel } from '../../PaperEditorPage';

export function PaperSourceDialog({ model }: { model: PaperWorkspaceModel }) {
  const { guardDirtyAction, copyFullLatex } = model;
  const { exportingFormat, showFullLatex, setShowFullLatex, copiedTex } = model.data;
  const { paper } = model;

  return (
    <ModalDialog
      open={showFullLatex}
      onOpenChange={setShowFullLatex}
      title={`${paper.title} · 整卷 LaTeX 源码`}
      widthClass="max-w-3xl"
      footer={
        <>
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            onClick={() => void copyFullLatex()}
          >
            {copiedTex ? <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedTex ? '已复制' : '复制全文'}
          </Button>
          <Button
            size="sm"
            variant="primary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            loading={Boolean(exportingFormat)}
            onClick={() => {
              setShowFullLatex(false);
              guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: true });
            }}
          >
            <Download className="h-3.5 w-3.5" />
            导出 LaTeX
          </Button>
        </>
      }
    >
      <pre data-arch-scope="advanced-drawer" className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 font-mono-data text-xs leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap">
        {paper.fullLatex || '（暂无整卷源码）'}
      </pre>
    </ModalDialog>
  );
}
