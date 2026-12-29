import { Download } from 'lucide-react';
import { Button, Spinner } from '@/components/ui/primitives';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function PdfPreview({ model }: { model: GradeWorkspaceModel }) {
    const {
    pdfPreviewOpen, setPdfPreviewOpen, pdfPreviewMode, pdfPreviewUrl, pdfLoading, closePdfPreview,
    triggerGuardedPdf,
  } = model.pdf;
  const { submission } = model;

  return (
    <Sheet
      open={pdfPreviewOpen}
      onOpenChange={(open) => {
        if (!open) closePdfPreview();
        else setPdfPreviewOpen(true);
      }}
    >
      <SheetContent
        title={`${pdfPreviewMode === 'detailed' ? '讲评批注 PDF（附扣分理由）' : '红笔批注 PDF（简洁版）'}预览 · ${submission.label}`}
        description="实时核查页边得分标注与中文评语排版，确认无误可直接下载归档"
        widthClass="max-w-4xl"
        headerRight={
          <Button
            size="sm"
            variant="brand"
            onClick={() => triggerGuardedPdf('download', pdfPreviewMode)}
          >
            <Download className="h-3.5 w-3.5" />
            下载 PDF
          </Button>
        }
      >
        {pdfLoading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
            <Spinner />
            正在生成并加载红笔批注 PDF…
          </div>
        ) : pdfPreviewUrl ? (
          <iframe
            src={pdfPreviewUrl}
            title="红笔批注 PDF 预览"
            className="h-full w-full border-0 bg-[var(--bg-stage)]"
          />
        ) : (
          <div className="p-8 text-center text-xs text-[var(--ink-muted)]">暂无可预览内容</div>
        )}
      </SheetContent>
    </Sheet>
  );
}
