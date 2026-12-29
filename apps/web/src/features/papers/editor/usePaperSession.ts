import { useBackgroundRedraw } from '../useBackgroundRedraw';
import { usePaperLayout } from '../PaperEditorFocusRail';
import { useContext, useEffect, useRef, useState } from 'react';
import { UNSAFE_DataRouterContext, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDefaultLayout } from 'react-resizable-panels';
import type { PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { parseIdParam } from '@/lib/urlState';
import { paperTabPath } from '../../bank/usePaperList';
import { type PaperExportFormat, type PaperExportPreflightResponse } from '@/lib/paperExportApi';
import { usePaperEvents } from '@/lib/sse';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { usePaperSourceViewer } from '../../paper-builder/usePaperSourceViewer';
import { type ActiveQuestionEditorHandle } from '../../paper-builder/PaperDirtyRouteBlocker';
import { type PendingPaperDirtyAction } from './dirtyAction';

export function usePaperSession() {
  const { paperId } = useParams<{ paperId: string }>();
  const [searchParams] = useSearchParams();
  const papersPath = paperTabPath('papers', parseIdParam(searchParams.get('classId')));
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const safeStorage =
    typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : undefined;
  const layout = usePaperLayout();
  const redraws = useBackgroundRedraw<PaperQuestion>(paperId);
  const editorLayout = useDefaultLayout({ id: 'hb-paper-editor-split', storage: safeStorage });

  const { connection } = usePaperEvents(paperId);
  const addQuestionLock = useSubmitLock();

  const [extractNarrowPane, setExtractNarrowPane] = useState<'progress' | 'viewer'>('progress');
  const [selectedQid, setSelectedQid] = useState<string | null>(searchParams.get('q'));
  const [focusPartRequest, setFocusPartRequest] = useState<{ partId: string; seq: number } | null>(null);
  const [recropRequest, setRecropRequest] = useState<{
    paperQuestionId: string;
    target: 'stem' | 'option' | 'part' | 'part_option';
    optionKey?: string;
    partId?: string;
    partNo?: string;
    seq: number;
  } | null>(null);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);
  const [preflightDialog, setPreflightDialog] = useState<{
    open: boolean;
    format: PaperExportFormat;
    formatLabel: string;
    showAnswers: boolean;
    preflight: PaperExportPreflightResponse | null;
    error?: string;
  }>({
    open: false,
    format: 'tex_zip',
    formatLabel: '试卷排版文件',
    showAnswers: true,
    preflight: null,
  });
  const preflightAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const pendingJumpFocusRef = useRef<{ partId?: string } | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [showFullLatex, setShowFullLatex] = useState(false);
  const [copiedTex, setCopiedTex] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState('');
  const [metaSubject, setMetaSubject] = useState('');
  const [photoCaptureOpen, setPhotoCaptureOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [mobileOutlineOpen, setMobileOutlineOpen] = useState(true);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedQids, setSelectedQids] = useState<string[]>([]);
  const [selectionAnchorQid, setSelectionAnchorQid] = useState<string | null>(null);
  const [mergeTargets, setMergeTargets] = useState<PaperQuestion[]>([]);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [pendingDirtyAction, setPendingDirtyAction] = useState<PendingPaperDirtyAction | null>(null);
  const [savingBeforeAction, setSavingBeforeAction] = useState(false);
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const bypassRouteBlockerRef = useRef(false);
  const lastAutoSortSigRef = useRef<string>('');
  const prevPaperIdRef = useRef(paperId);
  const activeEditorHandleRef = useRef<ActiveQuestionEditorHandle | null>(null);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (activeEditorHandleRef.current?.isDirty()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 切换路由 /papers/:paperA -> :paperB 时彻底重置当卷 UI 局部状态，防跨卷串状态
  useEffect(() => {
    setCollapsedGroups({});
    setMultiSelectMode(false);
    setSelectedQids([]);
    setSelectionAnchorQid(null);
    setMergeDialogOpen(false);
    setMergeTargets([]);
    setEditingMeta(false);
    setFocusPartRequest(null);
    setRecropRequest(null);
    preflightAbortRef.current?.abort();
    preflightAbortRef.current = null;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    pendingJumpFocusRef.current = null;
    setExportingFormat(null);
    setPreflightDialog((prev) => ({ ...prev, open: false, preflight: null, error: undefined }));
    lastAutoSortSigRef.current = '';
    if (prevPaperIdRef.current !== paperId) {
      prevPaperIdRef.current = paperId;
      setSelectedQid(
        typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('q') : null,
      );
    }
  }, [paperId]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const paperQuery = useQuery({
    queryKey: ['paper', paperId],
    queryFn: () => api.getPaper(paperId!),
    enabled: Boolean(paperId),
  });
  const extractTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'extract_paper'],
    queryFn: () => api.listPromptTemplates('extract_paper'),
  });

  const paper = paperQuery.data;
  const source = usePaperSourceViewer(paperId, paper?.pageCount);
  const { page, setPage, showSourceViewer, narrowPane, setNarrowPane } = source;
  const questions = paper?.questions ?? [];

  return {
    paperId, papersPath, navigate, queryClient, push, layout, redraws, editorLayout, connection,
    addQuestionLock, extractNarrowPane, setExtractNarrowPane, selectedQid, setSelectedQid,
    focusPartRequest, setFocusPartRequest, recropRequest, setRecropRequest, exportingFormat,
    setExportingFormat, preflightDialog, setPreflightDialog, preflightAbortRef, exportAbortRef,
    pendingJumpFocusRef, editorRevision, setEditorRevision, showFullLatex, setShowFullLatex, copiedTex,
    setCopiedTex, editingMeta, setEditingMeta, metaTitle, setMetaTitle, metaSubject, setMetaSubject,
    photoCaptureOpen, setPhotoCaptureOpen, collapsedGroups, setCollapsedGroups, mobileOutlineOpen,
    setMobileOutlineOpen, multiSelectMode, setMultiSelectMode, selectedQids, setSelectedQids,
    selectionAnchorQid, setSelectionAnchorQid, mergeTargets, setMergeTargets, mergeDialogOpen,
    setMergeDialogOpen, pendingDirtyAction, setPendingDirtyAction, savingBeforeAction,
    setSavingBeforeAction, hasDataRouter, bypassRouteBlockerRef, lastAutoSortSigRef,
    activeEditorHandleRef, meQuery, paperQuery, extractTemplatesQuery, paper, source, page, setPage,
    showSourceViewer, narrowPane, setNarrowPane, questions,
  };
}
