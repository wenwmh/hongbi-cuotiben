import { createPortal } from 'react-dom';
import { Printer } from 'lucide-react';
import { api } from '@/lib/api';
import { WorksheetPrintBody, type PrintableWorksheetItem } from '../WorksheetPrintBody';
import { Button } from '@/components/ui/primitives';
import { Switch } from '@/components/ui/controls';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import type { useMistakeWorksheet } from './useMistakeWorksheet';
import { WorksheetExportMenu } from '../WorksheetExportMenu';

export function MistakeWorksheetDrawer({ worksheet }: {
  worksheet: ReturnType<typeof useMistakeWorksheet>;
}) {
  const {
    printOpen, setPrintOpen, printWithAnswers, setPrintWithAnswers, exporter, worksheetItems,
    worksheetHeading,
  } = worksheet;
  return (
    <>
      {typeof document !== 'undefined' &&
        printOpen &&
        createPortal(
          <div className="print-only-worksheet">
            <MistakeWorksheet worksheet={worksheet} isPrintPortal />
          </div>,
          document.body,
        )}
      <Sheet
        open={printOpen}
        onOpenChange={(open) => {
          if (!open) exporter.abort();
          setPrintOpen(open);
        }}
      >
        <SheetContent
          title={`${worksheetHeading}（共 ${worksheetItems.length} 题）`}
          description="高清公式与清晰配图排版，支持直接打印为 A4 PDF 或导出可编辑文件"
          descriptionClassName="max-sm:hidden"
          widthClass="max-w-4xl"
          headerRight={
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none max-sm:min-h-[40px] max-sm:py-1">
                <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                <span>含答案与解析（卷末换页）</span>
              </label>
              <WorksheetExportMenu
                exporter={exporter}
                title={worksheetHeading}
                source={{ mistakeIds: worksheetItems.map((item) => item.id) }}
                includeAnswers={printWithAnswers}
              />
              <Button
                size="sm"
                variant="brand"
                className="max-sm:min-h-[40px]"
                onClick={() => window.print()}
              >
                <Printer className="h-3.5 w-3.5" />
                打印 / 存为 PDF
              </Button>
            </div>
          }
        >
          <MistakeWorksheet worksheet={worksheet} />
        </SheetContent>
      </Sheet>
    </>
  );
}

function MistakeWorksheet({ worksheet, isPrintPortal = false }: {
  worksheet: ReturnType<typeof useMistakeWorksheet>;
  isPrintPortal?: boolean;
}) {
  const { worksheetItems, worksheetHeading, printWithAnswers } = worksheet;
  return (
    <WorksheetPrintBody
      heading={worksheetHeading}
      subtitle={`共 ${worksheetItems.length} 题 · 姓名：____________ · 日期：____________`}
      items={worksheetItems.map(
        (m): PrintableWorksheetItem => ({
          key: isPrintPortal ? `print-${m.id}` : m.id,
          title: m.title,
          questionId: m.questionId,
          stemLatex: m.stemLatex,
          figureImageUrl: m.figureImageKey ? api.mistakeFigureUrl(m.id, m.figureImageKey) : null,
          figureSvg: m.figureSvg,
          figureMode: m.figureMode,
          figureKind: m.figureKind,
          structuredOptions: m.structuredOptions,
          optionsJson: m.optionsJson,
          optionLayout: m.optionLayout,
          parts: m.parts,
          studentWrongLatex: m.studentWrongLatex,
          studentWrongLabel: '典型错解',
          analysisLatex: m.analysisLatex,
        }),
      )}
      includeAnswers={printWithAnswers}
      isPrintPortal={isPrintPortal}
    />
  );
}
