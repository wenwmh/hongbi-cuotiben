import { useLayoutEffect, useRef, useState } from 'react';
import { type RecropSaveMode } from '../AnswerRegionManagerBar';
import { type PageAnswerRegionItem } from '@/components/PageViewer';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { type SplitPartDraft } from '../../review/QuestionResultCard';
import { type ResultItem } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';

export function useGradeDialogs(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
) {
  const { submissionId, cardsScrollRef } = route;
  const { latestUndoRef, consumedUndoIdsRef } = undo;

  const [regradeTarget, setRegradeTarget] = useState<{
    resultId: string;
    questionNo: string;
    submissionLabel: string;
  } | null>(null);
  const [regradeInstructions, setRegradeInstructions] = useState('');
  const [regradeTemplateId, setRegradeTemplateId] = useState('');
  const [regradeFormError, setRegradeFormError] = useState<string>();
  const regradeLock = useSubmitLock();
  const [pendingRegradeIds, setPendingRegradeIds] = useState<Record<string, boolean>>({});

  // 原地拆题、合题、补漏题、删题、固化标准卷与 PDF 预览抽屉状态
  const [splitTarget, setSplitTarget] = useState<ResultItem | null>(null);
  const [splitParts, setSplitParts] = useState<SplitPartDraft[]>([]);
  const [splitAutoRegrade, setSplitAutoRegrade] = useState(true);
  const [splitFieldErrors, setSplitFieldErrors] = useState<Record<string, string>>({});
  const [splitFormError, setSplitFormError] = useState<string>();
  const splitLock = useSubmitLock();

  const [mergeTarget, setMergeTarget] = useState<{
    first: ResultItem;
    second: ResultItem;
    questionNo: string;
    maxScore: string;
  } | null>(null);
  const [mergeFieldErrors, setMergeFieldErrors] = useState<{ questionNo?: string; maxScore?: string }>({});
  const [mergeFormError, setMergeFormError] = useState<string>();
  const mergeLock = useSubmitLock();

  const [addOpen, setAddOpen] = useState(false);
  const [addNo, setAddNo] = useState('');
  const [addMaxScore, setAddMaxScore] = useState('5');
  const [addPage, setAddPage] = useState('1');
  const [addAutoRegrade, setAddAutoRegrade] = useState(true);
  const [addFieldErrors, setAddFieldErrors] = useState<{ questionNo?: string; maxScore?: string; page?: string }>({});
  const [addFormError, setAddFormError] = useState<string>();
  const addLock = useSubmitLock();

  const [deleteTarget, setDeleteTarget] = useState<ResultItem | null>(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const [recropSliceTarget, setRecropSliceTarget] = useState<{
    item: ResultItem;
    regionIndex: number;
    page: number;
    bbox: PageAnswerRegionItem['bbox'] | null;
    mode: RecropSaveMode;
  } | null>(null);
  const [deletingRegionByResult, setDeletingRegionByResult] = useState<Record<string, number>>({});
  const inFlightRegionOpsRef = useRef<Map<string, number>>(new Map());
  const regionOpTokenRef = useRef(0);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [linkPaperOpen, setLinkPaperOpen] = useState(false);
  const [linkPaperId, setLinkPaperId] = useState('');
  const [linkPaperFormError, setLinkPaperFormError] = useState<string>();
  const linkPaperLock = useSubmitLock();
  const [calibrateItem, setCalibrateItem] = useState<ResultItem | null>(null);
  const [calibrateInstructions, setCalibrateInstructions] = useState('');
  const [calibrateIncludeOverridden, setCalibrateIncludeOverridden] = useState(false);
  const [calibrateFormError, setCalibrateFormError] = useState<string>();
  const calibrateLock = useSubmitLock();
  const [pdfMenuOpen, setPdfMenuOpen] = useState(false);
  useLayoutEffect(() => {
    setRecropSliceTarget(null);
    setDeletingRegionByResult({});
    inFlightRegionOpsRef.current.clear();
    if (cardsScrollRef.current) {
      cardsScrollRef.current.scrollTop = 0;
    }
    setRegradeTarget(null);
    setRegradeInstructions('');
    setRegradeTemplateId('');
    setRegradeFormError(undefined);
    setSplitTarget(null);
    setSplitFieldErrors({});
    setSplitFormError(undefined);
    setMergeTarget(null);
    setMergeFieldErrors({});
    setMergeFormError(undefined);
    setAddOpen(false);
    setAddFieldErrors({});
    setAddFormError(undefined);
    setDeleteTarget(null);
    setDeleteError(undefined);
    setPromoteOpen(false);
    setLinkPaperOpen(false);
    setLinkPaperFormError(undefined);
    setPdfMenuOpen(false);
    setCalibrateItem(null);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFormError(undefined);
    latestUndoRef.current = null;
    consumedUndoIdsRef.current.clear();
  }, [submissionId]);

  return {
    regradeTarget, setRegradeTarget, regradeInstructions, setRegradeInstructions, regradeTemplateId,
    setRegradeTemplateId, regradeFormError, setRegradeFormError, regradeLock, pendingRegradeIds,
    setPendingRegradeIds, splitTarget, setSplitTarget, splitParts, setSplitParts, splitAutoRegrade,
    setSplitAutoRegrade, splitFieldErrors, setSplitFieldErrors, splitFormError, setSplitFormError,
    splitLock, mergeTarget, setMergeTarget, mergeFieldErrors, setMergeFieldErrors, mergeFormError,
    setMergeFormError, mergeLock, addOpen, setAddOpen, addNo, setAddNo, addMaxScore, setAddMaxScore,
    addPage, setAddPage, addAutoRegrade, setAddAutoRegrade, addFieldErrors, setAddFieldErrors,
    addFormError, setAddFormError, addLock, deleteTarget, setDeleteTarget, deleteError, setDeleteError,
    deleteLock, recropSliceTarget, setRecropSliceTarget, deletingRegionByResult,
    setDeletingRegionByResult, inFlightRegionOpsRef, regionOpTokenRef, promoteOpen, setPromoteOpen,
    linkPaperOpen, setLinkPaperOpen, linkPaperId, setLinkPaperId, linkPaperFormError,
    setLinkPaperFormError, linkPaperLock, calibrateItem, setCalibrateItem, calibrateInstructions,
    setCalibrateInstructions, calibrateIncludeOverridden, setCalibrateIncludeOverridden,
    calibrateFormError, setCalibrateFormError, calibrateLock, pdfMenuOpen, setPdfMenuOpen,
  };
}
