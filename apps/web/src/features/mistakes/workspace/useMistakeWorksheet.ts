import { useEffect, useMemo, useState } from 'react';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useMistakeSelection } from './useMistakeSelection';
import { useWorksheetExport } from '../WorksheetExportMenu';

export function useMistakeWorksheet({ filters, search, selection }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  selection: ReturnType<typeof useMistakeSelection>;
}) {
  const { activeClass } = filters;
  const { activeStudentLabel, renderedClusters } = search;
  const { visibleCheckedClusters } = selection;
  const [printOpen, setPrintOpen] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);
  const exporter = useWorksheetExport();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (printOpen) document.body.classList.add('hb-printing-worksheet');
    else document.body.classList.remove('hb-printing-worksheet');
    return () => {
      document.body.classList.remove('hb-printing-worksheet');
    };
  }, [printOpen]);

  // 练习卷去重：每道共性题只印 1 次
  const worksheetItems = useMemo(() => {
    if (visibleCheckedClusters.length > 0) {
      return visibleCheckedClusters.map((c) => c.primary);
    }
    return renderedClusters.map((c) => c.primary);
  }, [visibleCheckedClusters, renderedClusters]);

  const worksheetHeading = useMemo(() => {
    if (activeStudentLabel && activeClass) {
      return `${activeClass.name} · ${activeStudentLabel} 错题巩固卷`;
    }
    if (activeStudentLabel) {
      return `${activeStudentLabel} 错题巩固卷`;
    }
    if (activeClass) {
      return `${activeClass.name} 高频错题讲评练习卷`;
    }
    return '班级高频错题巩固练习卷';
  }, [activeClass, activeStudentLabel]);

  return {
    printOpen, setPrintOpen, printWithAnswers, setPrintWithAnswers, exporter, worksheetItems,
    worksheetHeading,
  };
}
