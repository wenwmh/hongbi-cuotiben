import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { UNSAFE_DataRouterContext, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import { useDefaultLayout } from 'react-resizable-panels';
import { type ExportPdfMode } from '@/lib/api';
import { useBatchStream } from '../BatchLayout';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { patchSearchParams } from '@/lib/urlState';
import { type SameQuestionEntry, type SameQuestionScope } from '../SameQuestionNav';
import { useToast } from '@/app/providers';
import {
  type ResultFilter, type GradeNarrowPane, type QuestionDestination, type SelectionOrigin,
  parseResultFilterParam, serializeResultFilterParam,
} from './gradeRoute';

export function useGradeRoute() {
  const { batchId, submissionId } = useParams<{ batchId: string; submissionId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { autoAdvanceOnReview, setAutoAdvanceOnReview, setShortcutsHelpOpen } = useWorkbenchStore();
  const prefersReducedMotion = useReducedMotion();
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const cardsScrollRef = useRef<HTMLDivElement>(null);
  const selectionOriginRef = useRef<SelectionOrigin>('init');
  const [selectionScrollSeq, setSelectionScrollSeq] = useState(0);
  const [focusAnchorSeq, setFocusAnchorSeq] = useState(0);

  // 复用父级 BatchLayout 共享的单一 SSE 连接，不重复建立 EventSource
  const { connection } = useBatchStream();
  const safeStorage =
    typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : undefined;
  const splitLayout = useDefaultLayout({ id: 'hb-grade-split', storage: safeStorage });

  const [selection, setSelection] = useState<{
    key: string;
    id: string | null;
    page?: number;
    regionIndex?: number;
  }>();
  const [narrowPane, setNarrowPane] = useState<GradeNarrowPane>('cards');
  const filter = parseResultFilterParam(searchParams.get('filter'));
  const setFilter = useCallback(
    (next: ResultFilter) => {
      patchSearchParams(setSearchParams, { filter: serializeResultFilterParam(next) });
    },
    [setSearchParams],
  );
  const selectedIdRef = useRef<string | null>(null);
  const [actionHost, setActionHost] = useState<HTMLDivElement | null>(null);
  const [singleQuestion, setSingleQuestion] = useState(true);
  const [compactConfirmed, setCompactConfirmed] = useState<boolean | null>(null);
  const keyboardFocusResultRef = useRef<{ id: string; editScore: boolean } | null>(null);
  const activeSubmissionIdRef = useRef<string | undefined>(submissionId);
  useLayoutEffect(() => {
    activeSubmissionIdRef.current = submissionId;
    return () => { activeSubmissionIdRef.current = undefined; };
  }, [submissionId]);

  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const bypassRouteBlockerRef = useRef(false);
  const dirtyResultIdsRef = useRef<Set<string>>(new Set());
  const [hasDraft, setHasDraft] = useState(false);
  const handleResultDirtyChange = useCallback((resultId: string, dirty: boolean) => {
    if (dirty) dirtyResultIdsRef.current.add(resultId);
    else dirtyResultIdsRef.current.delete(resultId);
    setHasDraft(dirtyResultIdsRef.current.size > 0);
  }, []);
  const [pendingLeaveTarget, setPendingLeaveTarget] = useState<
    | {
        kind: 'navigate';
        url: string;
        focus?: { submissionId: string; resultId: string; editScore: boolean } | null;
      }
    | ({ kind: 'question'; currentId: string } & QuestionDestination)
    | {
        kind: 'filter';
        nextFilter: ResultFilter;
      }
    | {
        kind: 'pdf';
        action: 'preview' | 'download';
        mode: ExportPdfMode;
      }
    | null
  >(null);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyResultIdsRef.current.size > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);
  const sameQuestionFocusRef = useRef<{ submissionId: string; resultId: string; editScore: boolean } | null>(null);

  const [speedSession, setSpeedSession] = useState<{
    batchId: string;
    questionNo: string;
    entries: SameQuestionEntry[];
  } | null>(null);
  const speedEntry = speedSession?.entries.find((entry) => entry.submissionId === submissionId);
  const speedActive = speedSession && speedSession.batchId === batchId && !!speedEntry;
  const sameQuestionScope: SameQuestionScope = searchParams.get('sameQ') === 'issues' ? 'issues' : 'all';
  const setSameQuestionScope = useCallback(
    (next: SameQuestionScope) => {
      patchSearchParams(setSearchParams, { sameQ: next === 'issues' ? 'issues' : null });
    },
    [setSearchParams],
  );

  return {
    batchId, submissionId, searchParams, navigate, queryClient, push, autoAdvanceOnReview,
    setAutoAdvanceOnReview, setShortcutsHelpOpen, prefersReducedMotion, cardRefs, cardsScrollRef,
    selectionOriginRef, selectionScrollSeq, setSelectionScrollSeq, focusAnchorSeq, setFocusAnchorSeq,
    connection, splitLayout, selection, setSelection, narrowPane, setNarrowPane, filter, setFilter,
    selectedIdRef, actionHost, setActionHost, singleQuestion, setSingleQuestion, compactConfirmed, setCompactConfirmed,
    keyboardFocusResultRef, activeSubmissionIdRef, hasDataRouter, bypassRouteBlockerRef,
    dirtyResultIdsRef, hasDraft, handleResultDirtyChange, pendingLeaveTarget, setPendingLeaveTarget,
    sameQuestionFocusRef, speedSession, setSpeedSession, speedEntry, speedActive, sameQuestionScope,
    setSameQuestionScope,
  };
}
