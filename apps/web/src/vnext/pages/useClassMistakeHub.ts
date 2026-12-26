import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isPaperEligible } from '../api/figureEligibility';
import {
  classMistakeClient,
  type AcademicTerm,
  type ClassMistakeClient,
  type ClassMistakeHubData,
  type MistakeSource,
  type SourceFilter,
  type StudentTermLedger,
} from '../api/mistakes';

export type HubView = 'class' | 'student';
type ScopedHub = { termId: string; source: SourceFilter; data: ClassMistakeHubData };

function itemsMatchScope(
  items: { term_id: string; sources: MistakeSource[] }[],
  expectedTermId: string,
  source: SourceFilter,
): boolean {
  if (!expectedTermId && items.length > 1) {
    const uniqueTerms = new Set(items.map(i => i.term_id));
    if (uniqueTerms.size > 1) return false;
  }
  for (const item of items) {
    if (expectedTermId && item.term_id !== expectedTermId) return false;
    if (source !== 'all' && !item.sources.includes(source)) return false;
  }
  return true;
}

export function useClassMistakeHub(client: ClassMistakeClient = classMistakeClient) {
  const [view, setView] = useState<HubView>('class');
  const [selectedTermId, setSelectedTermId] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [className, setClassName] = useState('');
  const [terms, setTerms] = useState<AcademicTerm[]>([]);
  const [scopedHub, setScopedHub] = useState<ScopedHub>();
  const [loadingHub, setLoadingHub] = useState(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [studentId, setStudentId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<StudentTermLedger>();
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');

  const hubSeqRef = useRef(0);
  const hubAbortRef = useRef<AbortController | null>(null);
  const ledgerSeqRef = useRef(0);
  const ledgerAbortRef = useRef<AbortController | null>(null);
  const actionSeqRef = useRef(0);

  const resetAction = useCallback(() => {
    actionSeqRef.current += 1;
    setBusy(false);
  }, []);

  const loadHub = useCallback(async (targetTermId: string, targetSource: SourceFilter) => {
    const seq = ++hubSeqRef.current;
    hubAbortRef.current?.abort();
    const controller = new AbortController();
    hubAbortRef.current = controller;

    ledgerSeqRef.current += 1;
    ledgerAbortRef.current?.abort();
    resetAction();
    setScopedHub(undefined);
    setSelectedIds(new Set());
    setLedger(undefined);
    setLoadingLedger(false);
    setLoadingHub(true);
    setFailed(false);

    try {
      const next = await client.loadHub(
        { termId: targetTermId || undefined, source: targetSource },
        controller.signal,
      );
      if (seq !== hubSeqRef.current || controller.signal.aborted) return;
      if (next.terms.length) setTerms(next.terms);
      if (next.class_name) setClassName(next.class_name);

      const defaultTerm = next.terms.find(t => t.is_current)?.id || next.terms[0]?.id || '';
      const expectedTerm = targetTermId || defaultTerm || next.term_id || '';
      const termMismatch =
        (Boolean(targetTermId) && Boolean(next.term_id) && next.term_id !== targetTermId) ||
        (Boolean(expectedTerm) && Boolean(next.term_id) && next.term_id !== expectedTerm);
      if (termMismatch || !itemsMatchScope(next.class_mistakes, expectedTerm, targetSource)) {
        setScopedHub(undefined);
        setSelectedIds(new Set());
        setLedger(undefined);
        setFailed(true);
        return;
      }

      setScopedHub({ termId: expectedTerm, source: targetSource, data: next });
      setStudentId(prev => (prev && next.students.some(s => s.student_id === prev)
        ? prev : next.students[0]?.student_id ?? null));
    } catch {
      if (seq !== hubSeqRef.current || controller.signal.aborted) return;
      setScopedHub(undefined);
      setFailed(true);
    } finally {
      if (seq === hubSeqRef.current && !controller.signal.aborted) setLoadingHub(false);
    }
  }, [client, resetAction]);

  useEffect(() => {
    void loadHub(selectedTermId, source);
    return () => {
      hubSeqRef.current += 1;
      hubAbortRef.current?.abort();
    };
  }, [loadHub, selectedTermId, source]);

  const effectiveTermId = selectedTermId || terms.find(t => t.is_current)?.id || terms[0]?.id || '';
  const hubValid = Boolean(
    !loadingHub && !failed && scopedHub &&
    scopedHub.termId === effectiveTermId && scopedHub.source === source,
  );
  const activeHub = hubValid ? scopedHub!.data : undefined;

  useEffect(() => {
    const seq = ++ledgerSeqRef.current;
    ledgerAbortRef.current?.abort();
    setLedger(undefined);
    if (view !== 'student' || !hubValid || !studentId || !effectiveTermId) {
      setLoadingLedger(false);
      return;
    }
    const controller = new AbortController();
    ledgerAbortRef.current = controller;
    setLoadingLedger(true);

    client.loadStudentLedger(studentId, { termId: effectiveTermId, source }, controller.signal)
      .then(next => {
        if (seq !== ledgerSeqRef.current || controller.signal.aborted) return;
        if (
          next.student_id !== studentId ||
          next.term_id !== effectiveTermId ||
          !itemsMatchScope(next.mistakes, effectiveTermId, source)
        ) {
          setLedger(undefined);
          setNotice('学生错题档案季度或来源与当前筛选不一致，请重试。');
          return;
        }
        setLedger(next);
      })
      .catch(() => {
        if (seq !== ledgerSeqRef.current || controller.signal.aborted) return;
        setNotice('读取学生错题档案失败，请重试。');
      })
      .finally(() => {
        if (seq === ledgerSeqRef.current && !controller.signal.aborted) setLoadingLedger(false);
      });
    return () => {
      ledgerSeqRef.current += 1;
      controller.abort();
    };
  }, [client, view, hubValid, studentId, effectiveTermId, source]);

  const eligibleClassIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of activeHub?.class_mistakes ?? []) {
      const inScope = item.term_id === effectiveTermId && (source === 'all' || item.sources.includes(source));
      if (inScope && isPaperEligible(item)) ids.add(item.question_id);
    }
    return ids;
  }, [activeHub, effectiveTermId, source]);

  const eligibleDrillMistakes = useMemo(() => {
    if (!hubValid || loadingLedger || !studentId || !ledger) return [];
    if (ledger.student_id !== studentId || ledger.term_id !== effectiveTermId) return [];
    return ledger.mistakes.filter(
      m => m.term_id === effectiveTermId && (source === 'all' || m.sources.includes(source)) && isPaperEligible(m),
    );
  }, [hubValid, loadingLedger, studentId, ledger, effectiveTermId, source]);

  function handleSwitchView(nextView: HubView) {
    if (nextView === view) return;
    resetAction();
    setNotice('');
    setView(nextView);
  }

  function handleSelectStudent(nextStudentId: string) {
    if (nextStudentId === studentId) return;
    resetAction();
    ledgerSeqRef.current += 1;
    ledgerAbortRef.current?.abort();
    setLedger(undefined);
    setNotice('');
    setStudentId(nextStudentId);
  }

  function toggleQuestion(questionId: string) {
    if (!hubValid || !eligibleClassIds.has(questionId)) return;
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(questionId)) next.delete(questionId);
      else next.add(questionId);
      return next;
    });
  }

  async function handleAssemble() {
    if (!hubValid || !effectiveTermId) return;
    const validIds = Array.from(selectedIds).filter(qid => eligibleClassIds.has(qid));
    if (!validIds.length) return;
    const seq = ++actionSeqRef.current;
    setBusy(true);
    setNotice('');
    try {
      const res = await client.assembleReviewPaper({
        term_id: effectiveTermId,
        source,
        question_ids: validIds,
      });
      if (seq !== actionSeqRef.current) return;
      setNotice(`已生成讲评卷「${res.title}」（共 ${res.count} 题）`);
      setSelectedIds(new Set());
    } catch {
      if (seq !== actionSeqRef.current) return;
      setNotice('生成讲评卷失败，请重试。');
    } finally {
      if (seq === actionSeqRef.current) setBusy(false);
    }
  }

  async function handlePersonalDrill() {
    if (!hubValid || !studentId || !ledger || !eligibleDrillMistakes.length || !effectiveTermId) return;
    const seq = ++actionSeqRef.current;
    const targetName = ledger.student_name;
    setBusy(true);
    setNotice('');
    try {
      const res = await client.generatePersonalDrill({
        student_id: studentId,
        term_id: effectiveTermId,
        source,
        mistake_ids: eligibleDrillMistakes.map(m => m.mistake_id),
      });
      if (seq !== actionSeqRef.current) return;
      setNotice(`已为 ${targetName} 生成个人二刷卷「${res.title}」（共 ${res.count} 题）`);
    } catch {
      if (seq !== actionSeqRef.current) return;
      setNotice('生成个人二刷卷失败，请重试。');
    } finally {
      if (seq === actionSeqRef.current) setBusy(false);
    }
  }

  const validSelectedCount = Array.from(selectedIds).filter(qid => eligibleClassIds.has(qid)).length;

  return {
    view, selectedTermId, setSelectedTermId, source, setSource, className, terms,
    effectiveTermId, hubValid, activeHub, loadingHub, selectedIds, validSelectedCount,
    studentId, ledger, loadingLedger, eligibleDrillMistakes, busy, failed, notice,
    retryHub: () => loadHub(selectedTermId, source),
    handleSwitchView, handleSelectStudent, toggleQuestion, handleAssemble, handlePersonalDrill,
  };
}
