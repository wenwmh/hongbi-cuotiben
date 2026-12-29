import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Image as ImageIcon,
  Link2,
  Plus,
  Printer,
  RefreshCw,
  Search,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { loginName, type ClassRoom, type ClassStudentMistakeItem, type User } from '@hongbi/schema';
import { api, type BulkAddClassStudentsResponse, type ClassStudentActivation } from '@/lib/api';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { formatDateTime, formatQuestionHeading, formatScore } from '@/lib/format';
import { reviewVerdictMeta } from '@/lib/mistakesApi';
import { paperExportApi, type WorksheetExportFormat } from '@/lib/paperExportApi';
import { StaleSessionError } from '@/lib/sessionChanges';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  WorksheetPrintBody,
  type PrintableWorksheetItem,
} from '@/features/mistakes/WorksheetPrintBody';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Badge,
  Button,
  buttonVariants,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { TRANSITION_SNAPPY } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { useToast } from '@/app/providers';
import {
  ClassRosterBulkBar,
  ClassRosterBulkDialog,
  RosterSelectAllCheckbox,
} from './ClassRosterBulk';
import { useRosterBulkRemoval } from './useRosterBulkRemoval';
import { usePageTimeout } from './usePageTimeout';
import { OnboardButton } from './OnboardDialog';
import { TemporaryResetButton } from '../auth/TemporaryPassword';

function buildStudentSubmissionHref(item: ClassStudentMistakeItem): string {
  const params = new URLSearchParams();
  params.set('resultId', item.questionResultId);
  if (item.page && Number.isInteger(item.page) && item.page >= 1) {
    params.set('page', String(item.page));
  }
  return `/batches/${encodeURIComponent(item.batchId)}/submissions/${encodeURIComponent(item.submissionId)}?${params.toString()}`;
}

export function ClassesPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const schedule = usePageTimeout();
  const reducedMotion = useReducedMotion();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlClassId = parseIdParam(searchParams.get('classId'));

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(urlClassId);
  const [knownCounts, setKnownCounts] = useState<Record<string, number>>({});

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [createNameError, setCreateNameError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const createLock = useSubmitLock();

  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [copiedLinkCode, setCopiedLinkCode] = useState<string | null>(null);

  const [importDraft, setImportDraft] = useState<{ classId: string; text: string } | null>(null);
  const studentsText = importDraft?.text ?? '';
  const [studentsFieldError, setStudentsFieldError] = useState<string>();
  const [addStudentsFormError, setAddStudentsFormError] = useState<string>();
  const [bulkImportResult, setBulkImportResult] = useState<{
    activations: ClassStudentActivation[];
    addedExisting: string[];
    alreadyInClass: string[];
    failed: Array<{ username: string; reason: string }>;
  } | null>(null);
  const [copiedActivationKey, setCopiedActivationKey] = useState<string | null>(null);
  const addStudentsLock = useSubmitLock();
  const [refreshCodeOpen, setRefreshCodeOpen] = useState(false);
  const [refreshCodeError, setRefreshCodeError] = useState<string | null>(null);
  const refreshCodeLock = useSubmitLock();
  const [studentSearch, setStudentSearch] = useState('');

  // 移出班级学生确认框（单人保留 + 锁定目标班级 + 焦点恢复）
  const [removingStudent, setRemovingStudent] = useState<{
    classId: string;
    className: string;
    student: User;
  } | null>(null);
  const [removeStudentError, setRemoveStudentError] = useState<string | null>(null);
  const removeStudentLock = useSubmitLock();
  const removeStudentTriggerRef = useRef<HTMLButtonElement | null>(null);

  // 按学生穿透查看个人错题与订正档案抽屉 + 专属巩固卷打印
  const [profileStudent, setProfileStudent] = useState<User | null>(null);
  const [printMode, setPrintMode] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);
  const [exportingWorksheet, setExportingWorksheet] = useState(false);
  const worksheetExportAbortRef = useRef<AbortController | null>(null);

  const abortWorksheetExport = useCallback(() => {
    worksheetExportAbortRef.current?.abort();
    worksheetExportAbortRef.current = null;
    setExportingWorksheet(false);
  }, []);

  useEffect(() => {
    return () => {
      worksheetExportAbortRef.current?.abort();
      worksheetExportAbortRef.current = null;
    };
  }, []);
  const parsedBatchStudents = useMemo(() => {
    const rawTokens = studentsText
      .split(/[\n,，、\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const seen = new Set<string>();
    const valid: string[] = [];
    const duplicates: string[] = [];
    const invalid: string[] = [];
    for (const token of rawTokens) {
      if (!loginName.safeParse(token).success) {
        invalid.push(token);
      } else if (seen.has(token)) {
        duplicates.push(token);
      } else {
        seen.add(token);
        valid.push(token);
      }
    }
    return { valid, duplicates, invalid };
  }, [studentsText]);
  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const classes = useMemo(() => classesQuery.data ?? [], [classesQuery.data]);
  const selectedId = useMemo(() => {
    if (urlClassId && classes.some((c) => c.id === urlClassId)) return urlClassId;
    if (localSelectedId && classes.some((c) => c.id === localSelectedId)) return localSelectedId;
    return classes[0]?.id ?? null;
  }, [urlClassId, localSelectedId, classes]);

  // 若 URL 携带了不存在的 classId，在班级列表加载完成后清理掉
  useEffect(() => {
    if (!classesQuery.isSuccess || !urlClassId) return;
    if (!classes.some((c) => c.id === urlClassId)) {
      patchSearchParams(setSearchParams, { classId: null, tab: null, assignmentId: null });
    }
  }, [classesQuery.isSuccess, urlClassId, classes, setSearchParams]);

  // 退出打印模式、切换学生/班级或关闭档案抽屉时立即中止在途导出，防止跨学生误下载
  useEffect(() => {
    if (!printMode || !profileStudent) {
      abortWorksheetExport();
    }
    return () => {
      worksheetExportAbortRef.current?.abort();
      worksheetExportAbortRef.current = null;
      setExportingWorksheet(false);
    };
  }, [printMode, profileStudent?.id, selectedId, abortWorksheetExport]);

  // 切换班级或路由变化时立即清空名册搜索词、关闭单人移出弹窗与旧班级学生档案抽屉，彻底杜绝跨班误操作
  useEffect(() => {
    setStudentSearch('');
    setProfileStudent(null);
    setPrintMode(false);
    setRemovingStudent(null);
    setRemoveStudentError(null);
    removeStudentTriggerRef.current = null;
  }, [selectedId, location.search]);

  const studentsQuery = useQuery({
    queryKey: ['class', selectedId, 'students'],
    queryFn: () => api.listClassStudents(selectedId!),
    enabled: Boolean(selectedId),
  });

  useEffect(() => {
    if (selectedId && studentsQuery.isSuccess) {
      const count = studentsQuery.data.length;
      setKnownCounts((prev) => (prev[selectedId] === count ? prev : { ...prev, [selectedId]: count }));
    }
  }, [selectedId, studentsQuery.isSuccess, studentsQuery.data]);

  const studentMistakesQuery = useQuery({
    queryKey: ['class-student-mistakes', selectedId, profileStudent?.id],
    queryFn: () => api.getClassStudentMistakes(selectedId!, profileStudent!.id),
    enabled: Boolean(selectedId && profileStudent?.id),
  });

  // 打开专属错题巩固卷打印模式时启用全局打印样式，确保多页自然跨 A4 打印
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (profileStudent && printMode) document.body.classList.add('hb-printing-worksheet');
    else document.body.classList.remove('hb-printing-worksheet');
    return () => {
      document.body.classList.remove('hb-printing-worksheet');
    };
  }, [profileStudent, printMode]);

  const createMutation = useMutation({
    mutationFn: (trimmedName: string) => api.createClass({ name: trimmedName }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['classes'] });
      setCreateOpen(false);
      setName('');
      setCreateNameError(undefined);
      setCreateFormError(undefined);
      setLocalSelectedId(created.id);
      patchSearchParams(setSearchParams, { classId: created.id, tab: null, assignmentId: null });
      push(`已创建班级「${created.name}」，班级码：${created.code}`, 'success');
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => createLock.release(),
  });

  const addStudentsMutation = useMutation({
    mutationFn: ({ classId, usernames }: { classId: string; usernames: string[] }) =>
      api.addClassStudents(classId, { students: usernames.map((username) => ({ username })) }),
    onSuccess: (_, { classId }) => {
      void queryClient.invalidateQueries({ queryKey: ['class', classId, 'students'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
    },
  });
  const { reset: resetImport } = addStudentsMutation;
  const { release: releaseImport } = addStudentsLock;
  useLayoutEffect(() => {
    // 切班时解绑本次提交的界面回调，旧请求仍按提交时的班级刷新名册。
    resetImport();
    releaseImport();
    setImportDraft(null);
    setBulkImportResult(null);
    setCopiedActivationKey(null);
  }, [selectedId, resetImport, releaseImport]);

  const showImportResult = (res: BulkAddClassStudentsResponse | User[], { classId }: { classId: string }) => {
    if (Array.isArray(res)) {
      setImportDraft(null);
      push(`已向班级花名册录入 ${res.length} 名学生`, 'success');
      return;
    }

    const hasStructuredBreakdown =
      res.activations !== undefined || res.addedExisting !== undefined ||
      res.alreadyInClass !== undefined || res.failed !== undefined;

    if (hasStructuredBreakdown) {
      const activations = res.activations ?? [];
      const addedExisting = res.addedExisting ?? [];
      const alreadyInClass = res.alreadyInClass ?? [];
      const failed = res.failed ?? [];
      setImportDraft({ classId, text: '' });
      setBulkImportResult({ activations, addedExisting, alreadyInClass, failed });
      const summaryParts: string[] = [];
      if (activations.length > 0) summaryParts.push(`新建待激活 ${activations.length} 人`);
      if (addedExisting.length > 0) summaryParts.push(`已有账号直接入班 ${addedExisting.length} 人`);
      if (alreadyInClass.length > 0) summaryParts.push(`已在班 ${alreadyInClass.length} 人`);
      if (failed.length > 0) summaryParts.push(`失败 ${failed.length} 人`);
      push(
        summaryParts.length > 0 ? `批量导入完成：${summaryParts.join('，')}` : '批量导入处理完成',
        failed.length > 0 && activations.length === 0 && addedExisting.length === 0 ? 'error' : 'success',
      );
      return;
    }

    const count = res.students?.length ?? 0;
    setImportDraft(null);
    push(`已向班级花名册录入 ${count} 名学生`, 'success');
  };

  const refreshClassCodeMutation = useMutation({
    mutationFn: (classId: string) => api.refreshClassCode(classId),
    onSuccess: (res, classId) => {
      const nextCode = res.joinCode || res.class?.code;
      if (nextCode) {
        queryClient.setQueryData<ClassRoom[]>(['classes'], (prev) =>
          prev
            ? prev.map((c) =>
                c.id === classId ? { ...(res.class ?? c), code: nextCode } : c,
              )
            : prev,
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['classes'] });
      setCopiedCode(null);
      setCopiedLinkCode(null);
      setRefreshCodeOpen(false);
      setRefreshCodeError(null);
      push(`班级码已刷新为 ${nextCode ?? ''}，旧班级码与旧注册链接已失效`, 'success');
    },
    onError: (err) => setRefreshCodeError((err as Error).message),
    onSettled: () => refreshCodeLock.release(),
  });

  const copyActivationText = async (key: string, text: string, successMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedActivationKey(key);
      push(successMsg, 'success');
      schedule(() => setCopiedActivationKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      push(`请手动复制：${text}`, 'info');
    }
  };

  const removeStudentMutation = useMutation({
    mutationFn: (target: { classId: string; className: string; student: User }) =>
      assignmentsApi.removeClassStudent(target.classId, target.student.id),
    onSuccess: (_data, target) => {
      void queryClient.invalidateQueries({ queryKey: ['class', target.classId, 'students'] });
      void queryClient.invalidateQueries({
        queryKey: ['class-student-mistakes', target.classId, target.student.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      if (profileStudent?.id === target.student.id) {
        setProfileStudent(null);
        setPrintMode(false);
      }
      setRemovingStudent(null);
      setRemoveStudentError(null);
      push(`已将「${target.student.username}」移出「${target.className}」`, 'success');
    },
    onError: (err) => setRemoveStudentError((err as Error).message),
    onSettled: () => removeStudentLock.release(),
  });

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      push(`已复制班级码 ${code}`, 'success');
      schedule(() => setCopiedCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制班级码：${code}`, 'info');
    }
  };

  const copyRegisterLink = async (code: string) => {
    const inviteUrl = `${window.location.origin}/join?code=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLinkCode(code);
      push('已复制班级邀请链接，新生注册与老生加入均可使用', 'success');
      schedule(() => setCopiedLinkCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制班级邀请链接：${inviteUrl}`, 'info');
    }
  };

  const handleSelectClass = (classId: string) => {
    setLocalSelectedId(classId);
    patchSearchParams(setSearchParams, { classId, tab: null, assignmentId: null });
  };

  const activeClass = classes.find((c) => c.id === selectedId) ?? null;
  const students = studentsQuery.data ?? [];
  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) => s.username.toLowerCase().includes(q) || s.displayName?.toLowerCase().includes(q));
  }, [students, studentSearch]);

  const handleBulkStudentRemoved = useCallback((studentId: string) => {
    setProfileStudent((cur) => {
      if (cur?.id === studentId) {
        setPrintMode(false);
        return null;
      }
      return cur;
    });
  }, []);

  const rosterBulk = useRosterBulkRemoval({
    classId: activeClass?.id ?? null,
    className: activeClass?.name ?? '',
    visibleStudents: filteredStudents,
    filterKey: studentSearch.trim(),
    onStudentRemoved: handleBulkStudentRemoved,
  });

  const profileData = studentMistakesQuery.data;
  const profileItems = profileData?.items ?? [];
  const studentWorksheetHeading =
    activeClass && profileStudent
      ? `${activeClass.name} · ${profileStudent.displayName || profileStudent.username} 专属错题巩固卷`
      : '学生专属错题巩固卷';

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[var(--bg-canvas)]">
      <div
        data-slot="classes-centered-desk"
        className="mx-auto w-full max-w-[1120px] flex-1 space-y-5 px-4 py-6 sm:px-6 sm:py-8"
      >
        {/* 1. 一级页头 */}
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="font-display text-[22px] sm:text-[24px] font-semibold tracking-tight text-[var(--ink-primary)]">
              班级与花名册
            </h1>
            <p className="mt-1 text-[13.5px] sm:text-[14px] text-[var(--ink-secondary)]">
              分享 6 位班级码让学生自助进班，随时管理花名册与学生个人错题档案
            </p>
          </div>
        </header>

        {/* 2. 水平班级切换标签栏 + 右侧新建班级（彻底移除孤立 240px 左白栏） */}
        <div
          data-slot="class-switcher-bar"
          className="flex items-center justify-between gap-3 border-b border-[var(--border-default)]"
        >
          <div className="relative min-w-0 flex-1">
          <motion.div
            layoutScroll
            role="navigation"
            aria-label="班级切换"
            className="flex min-w-0 items-center gap-1 overflow-x-auto pr-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:pr-0"
          >
            {classesQuery.isLoading ? (
              <div className="inline-flex items-center py-2.5 text-xs text-[var(--ink-muted)]">
                <Spinner className="mr-2" />
                加载班级中…
              </div>
            ) : classesQuery.isError ? (
              <div className="flex items-center gap-2 py-2 text-xs text-[var(--verdict-wrong)]">
                <span>加载失败：{(classesQuery.error as Error).message}</span>
                <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : classes.length === 0 ? (
              <span className="py-2.5 text-[13px] text-[var(--ink-muted)]">
                还没有班级，点击右侧按钮新建首个班级
              </span>
            ) : (
              classes.map((cls) => {
                const active = cls.id === selectedId;
                const count =
                  active && studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
                    ? students.length
                    : knownCounts[cls.id];
                return (
                  <button
                    key={cls.id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => handleSelectClass(cls.id)}
                    className={cn(
                      'relative inline-flex shrink-0 items-center gap-1.5 px-3 py-2.5 max-sm:min-h-[42px] text-[14px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]',
                      active
                        ? 'font-semibold text-[var(--brand-ink)]'
                        : 'font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <span className="whitespace-nowrap">{cls.name}</span>
                    {count !== undefined && (
                      <span
                        className={cn(
                          'rounded-[3px] px-1.5 py-0.5 font-mono-data text-[11px] tabular-nums',
                          active
                            ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                            : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]',
                        )}
                      >
                        {count}
                      </span>
                    )}
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'classes-active-tab-indicator'}
                        transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                        data-slot="class-tab-indicator"
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-1 bottom-0 h-[2px] bg-[var(--brand)]"
                      />
                    )}
                  </button>
                );
              })
            )}
          </motion.div>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-[var(--bg-canvas)] to-transparent sm:hidden"
          />
          </div>

          <Button
            size="sm"
            variant="secondary"
            className="mb-1.5 shrink-0 max-sm:min-h-[40px]"
            onClick={() => {
              setCreateNameError(undefined);
              setCreateFormError(undefined);
              setCreateOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            新建班级
          </Button>
        </div>

        {/* 3. 当前班级主案头与花名册 */}
        {!activeClass ? (
          <div className="py-10">
            <EmptyState
              icon={<Users className="h-7 w-7" />}
              title="选择或新建一个班级"
              description="创建班级后可分享 6 位班级码让学生自助进班，并前往「作业与阅卷」布置在线作业或批量传卷批改。"
              action={
                <Button
                  variant="primary"
                  className="max-sm:min-h-[40px]"
                  onClick={() => {
                    setCreateNameError(undefined);
                    setCreateFormError(undefined);
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" />
                  新建首个班级
                </Button>
              }
            />
          </div>
        ) : (
          <div data-slot="classes-detail-pane" className="space-y-5">
            {/* 班级头部 + 一体化 6 位班级码邀请票据块（全场唯一深色主按钮，彻底告别 5 按钮挤两行打架） */}
            <section className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
              <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4.5">
                <div className="min-w-0">
                  <h2 className="font-display text-[22px] font-semibold tracking-tight text-[var(--ink-primary)]">
                    {activeClass.name}
                  </h2>
                  <p className="mt-1 text-[12px] text-[var(--ink-muted)]">
                    创建于 {formatDateTime(activeClass.createdAt)} · 共{' '}
                    <span className="font-mono-data font-semibold tabular-nums text-[var(--ink-primary)]">
                      {studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
                        ? students.length
                        : (knownCounts[activeClass.id] ?? '—')}
                    </span>{' '}
                    名学生
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <OnboardButton key={activeClass.id} active={activeClass} classes={classes} />
                  <Link
                    to={`/batches?classId=${encodeURIComponent(activeClass.id)}`}
                    className={cn(
                      buttonVariants({ variant: 'secondary', size: 'sm' }),
                      'max-sm:min-h-[40px]',
                    )}
                  >
                    查看本班作业与阅卷
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-sm:min-h-[40px]"
                    onClick={() => {
                      setStudentsFieldError(undefined);
                      setAddStudentsFormError(undefined);
                      setImportDraft({ classId: activeClass.id, text: '' });
                    }}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    批量录入学生（激活码）
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    className="max-sm:min-h-[40px]"
                    onClick={() =>
                      navigate(
                        `/batches?create=assignment&classId=${encodeURIComponent(activeClass.id)}`,
                      )
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    给本班布置作业
                  </Button>
                </div>
              </div>

              {/* 6 位班级码邀请票据条：次级/幽灵轻操作，不与上方主行动抢视觉焦点 */}
              <div
                data-slot="class-code-share-bar"
                className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3"
              >
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <div className="flex items-baseline gap-2.5">
                    <span className="text-[12px] font-medium text-[var(--ink-muted)]">6 位班级码</span>
                    <span className="font-mono-data text-[20px] font-bold tracking-[0.22em] text-[var(--brand)]">
                      {activeClass.code}
                    </span>
                  </div>
                  <p className="text-[13px] text-[var(--ink-secondary)]">
                    发到班级群，新生注册或老生登录均可自助加入本班
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                    onClick={() => void copyCode(activeClass.code)}
                  >
                    {copiedCode === activeClass.code ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                        已复制班级码
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        复制班级码
                      </>
                    )}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-sm:min-h-[40px]"
                    onClick={() => void copyRegisterLink(activeClass.code)}
                  >
                    {copiedLinkCode === activeClass.code ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                        已复制邀请链接
                      </>
                    ) : (
                      <>
                        <Link2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                        复制班级邀请链接
                      </>
                    )}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                    onClick={() => {
                      setRefreshCodeError(null);
                      setRefreshCodeOpen(true);
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    刷新班级码
                  </Button>
                </div>
              </div>
            </section>

            {/* 学生花名册（学生姓名放大至 15px 作为行主角，切班平滑柔化无骨架闪烁） */}
            <section
              data-slot="class-roster-section"
              className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-5 py-3">
                <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  学生花名册（
                  {studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
                    ? students.length
                    : (knownCounts[activeClass.id] ?? '…')}
                  ）
                </h3>
                {students.length > 0 && (
                  <div className="relative w-full sm:w-56">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                    <Input
                      value={studentSearch}
                      onChange={(e) => setStudentSearch(e.target.value)}
                      placeholder="筛选学生…"
                      aria-label="筛选班级学生"
                      className="sm:h-8 max-sm:min-h-[40px] pl-8 sm:text-[13px] max-sm:text-[16px]"
                    />
                  </div>
                )}
              </div>

              {/* 花名册批量移出工具条与逐项进度 */}
              <ClassRosterBulkBar removal={rosterBulk} totalVisible={filteredStudents.length} />

              {studentsQuery.isLoading ? (
                <div className="space-y-2 p-5">
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                </div>
              ) : studentsQuery.isError ? (
                <div className="flex items-center justify-between px-5 py-4 text-[13px] text-[var(--verdict-wrong)]">
                  <span className="flex items-center gap-1.5">
                    <AlertCircle className="h-4 w-4" />
                    加载名册失败：{(studentsQuery.error as Error).message}
                  </span>
                  <Button size="sm" variant="secondary" onClick={() => void studentsQuery.refetch()}>
                    重试
                  </Button>
                </div>
              ) : students.length === 0 ? (
                <p className="px-5 py-10 text-center text-[13.5px] text-[var(--ink-muted)]">
                  尚无学生记录。可将 6 位班级码或班级邀请链接发到班级群，或点击上方「批量录入学生」快速建立花名册。
                </p>
              ) : filteredStudents.length === 0 ? (
                <p className="px-5 py-8 text-center text-[13.5px] text-[var(--ink-muted)]">
                  没有找到匹配「{studentSearch}」的学生。
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[12px] text-[var(--ink-secondary)]">
                      <tr>
                        <th className="w-10 whitespace-nowrap py-2.5 pl-2 pr-0.5 sm:pl-5 sm:pr-1">
                          <label
                            className="flex cursor-pointer items-center max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <RosterSelectAllCheckbox removal={rosterBulk} />
                          </label>
                        </th>
                        <th className="whitespace-nowrap px-1.5 py-2.5 font-medium sm:px-4">学生</th>
                        <th className="hidden whitespace-nowrap px-2 py-2.5 font-medium sm:table-cell sm:px-5">账号状态</th>
                        <th className="hidden whitespace-nowrap px-3 py-2.5 font-medium sm:table-cell sm:px-5">加入时间</th>
                        <th className="whitespace-nowrap pl-1 pr-2 py-2.5 text-right font-medium sm:px-5">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-default)]">
                      {filteredStudents.map((s) => {
                        const isChecked = rosterBulk.selectedIds.has(s.id);
                        const isBusy = rosterBulk.busy(s.id);
                        return (
                          <tr
                            key={s.id}
                            className={cn(
                              'hover:bg-[var(--bg-subtle)]/55',
                              isChecked && 'bg-[var(--brand-tint)]/45',
                              isBusy && 'opacity-60',
                            )}
                          >
                            <td className="w-10 whitespace-nowrap py-2.5 pl-2 pr-0.5 sm:py-3 sm:pl-5 sm:pr-1">
                              <label
                                className="flex cursor-pointer items-center max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <Checkbox
                                  aria-label={`选择学生 ${s.username}`}
                                  checked={isChecked}
                                  disabled={isBusy}
                                  onCheckedChange={(checked) => rosterBulk.select(s.id, Boolean(checked))}
                                />
                              </label>
                            </td>
                            <td className="max-w-[136px] px-1.5 py-2.5 text-[14px] font-medium text-[var(--ink-primary)] sm:max-w-none sm:whitespace-nowrap sm:px-4 sm:py-3 sm:text-[15px]">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate">{s.displayName || s.username}{s.displayName && s.username !== s.displayName && <small className="ml-2 text-[var(--ink-muted)]">{s.username}</small>}</span>
                                {s.disabled && (
                                  <Badge tone="wrong" className="shrink-0 sm:hidden">
                                    已停用
                                  </Badge>
                                )}
                              </div>
                            </td>
                            <td className="hidden whitespace-nowrap px-2 py-3 sm:table-cell sm:px-5">
                              <Badge tone={s.disabled ? 'wrong' : 'correct'}>
                                {s.disabled ? '已停用' : '正常'}
                              </Badge>
                            </td>
                            <td className="hidden whitespace-nowrap px-3 py-3 font-mono-data text-[12px] text-[var(--ink-muted)] sm:table-cell sm:px-5">
                              {formatDateTime(s.createdAt)}
                            </td>
                            <td className="whitespace-nowrap pl-1 pr-2 py-2.5 text-right sm:px-5 sm:py-3">
                              <div className="inline-flex items-center justify-end gap-1 sm:gap-1.5">
                                {s.allowPasswordReset && !s.disabled && <TemporaryResetButton student={s} classId={activeClass.id} />}
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  aria-label={`查看错题档案 ${s.username}`}
                                  className="whitespace-nowrap max-sm:min-h-[40px] max-sm:px-2"
                                  onClick={() => {
                                    setPrintMode(false);
                                    setProfileStudent(s);
                                  }}
                                >
                                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
                                  <span className="sm:hidden">档案</span>
                                  <span className="hidden sm:inline">查看错题档案</span>
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={isBusy}
                                  aria-label={`移出班级 ${s.username}`}
                                  title={`移出班级 ${s.username}`}
                                  className="whitespace-nowrap max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]"
                                  onClick={(event) => {
                                    if (!activeClass) return;
                                    removeStudentTriggerRef.current = event.currentTarget;
                                    setRemoveStudentError(null);
                                    setRemovingStudent({
                                      classId: activeClass.id,
                                      className: activeClass.name,
                                      student: s,
                                    });
                                  }}
                                >
                                  <UserMinus className="h-3.5 w-3.5" />
                                  <span className="hidden sm:inline">移出班级</span>
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* 按学生穿透查看个人错题与订正档案抽屉（Radix Sheet：Esc 关闭、焦点陷阱与关闭后焦点恢复） */}
      <Sheet
        open={Boolean(profileStudent)}
        onOpenChange={(open) => {
          if (!open) {
            abortWorksheetExport();
            setProfileStudent(null);
            setPrintMode(false);
          }
        }}
      >
        <SheetContent
          title={profileStudent ? `${profileStudent.displayName || profileStudent.username} · 错题与订正档案` : '学生错题档案'}
          description={
            activeClass
              ? `${activeClass.name} · 仅统计本班测评与作业错题`
              : '仅统计本班测评与作业错题'
          }
          descriptionClassName={printMode ? 'max-sm:hidden' : undefined}
          widthClass="max-w-3xl"
          headerRight={
            profileStudent && activeClass ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {printMode ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-sm:min-h-[40px]"
                      onClick={() => {
                        abortWorksheetExport();
                        setPrintMode(false);
                      }}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      返回档案
                    </Button>
                    <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none max-sm:min-h-[40px] max-sm:py-1">
                      <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                      <span>含答案与解析（卷末换页）</span>
                    </label>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={exportingWorksheet}
                          disabled={exportingWorksheet || profileItems.length === 0}
                          className="max-sm:min-h-[40px]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          导出
                          <ChevronDown className="h-3 w-3 opacity-70" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          disabled={exportingWorksheet || profileItems.length === 0}
                          onSelect={() => {
                            const includeAnswers = printWithAnswers;
                            worksheetExportAbortRef.current?.abort();
                            const controller = new AbortController();
                            worksheetExportAbortRef.current = controller;
                            setExportingWorksheet(true);
                            void paperExportApi
                              .downloadWorksheetExport(
                                {
                                  title: studentWorksheetHeading,
                                  format: 'tex_zip' satisfies WorksheetExportFormat,
                                  includeAnswers,
                                  questionResultIds: profileItems.map((item) => item.questionResultId),
                                },
                                { signal: controller.signal },
                              )
                              .then(() => {
                                if (controller.signal.aborted) return;
                                push(
                                  includeAnswers
                                    ? '已打包导出 LaTeX 含图压缩包（含 figures/ 目录与卷末答案）'
                                    : '已打包导出 LaTeX 含图压缩包（纯试题版，含 figures/ 目录）',
                                  'success',
                                );
                              })
                              .catch((err) => {
                                if (
                                  controller.signal.aborted ||
                                  err instanceof StaleSessionError ||
                                  (err as { name?: string })?.name === 'AbortError'
                                ) {
                                  return;
                                }
                                push((err as Error).message || '导出失败', 'error');
                              })
                              .finally(() => {
                                if (worksheetExportAbortRef.current === controller) {
                                  setExportingWorksheet(false);
                                }
                              });
                          }}
                        >
                          导出 LaTeX 含图包 (.zip)
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={exportingWorksheet || profileItems.length === 0}
                          onSelect={() => {
                            const includeAnswers = printWithAnswers;
                            worksheetExportAbortRef.current?.abort();
                            const controller = new AbortController();
                            worksheetExportAbortRef.current = controller;
                            setExportingWorksheet(true);
                            void paperExportApi
                              .downloadWorksheetExport(
                                {
                                  title: studentWorksheetHeading,
                                  format: 'md_zip' satisfies WorksheetExportFormat,
                                  includeAnswers,
                                  questionResultIds: profileItems.map((item) => item.questionResultId),
                                },
                                { signal: controller.signal },
                              )
                              .then(() => {
                                if (controller.signal.aborted) return;
                                push(
                                  includeAnswers
                                    ? '已打包导出 Markdown 含图压缩包（含 figures/ 目录与卷末答案）'
                                    : '已打包导出 Markdown 含图压缩包（纯试题版，含 figures/ 目录）',
                                  'success',
                                );
                              })
                              .catch((err) => {
                                if (
                                  controller.signal.aborted ||
                                  err instanceof StaleSessionError ||
                                  (err as { name?: string })?.name === 'AbortError'
                                ) {
                                  return;
                                }
                                push((err as Error).message || '导出失败', 'error');
                              })
                              .finally(() => {
                                if (worksheetExportAbortRef.current === controller) {
                                  setExportingWorksheet(false);
                                }
                              });
                          }}
                        >
                          导出 Markdown 含图包 (.zip)
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <Button
                      size="sm"
                      variant="brand"
                      className="max-sm:min-h-[40px]"
                      onClick={() => window.print()}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      打印 / 存为 PDF
                    </Button>
                  </>
                ) : (
                  <>
                    <Link
                      to={`/mistakes?classId=${encodeURIComponent(activeClass.id)}&studentId=${encodeURIComponent(profileStudent.id)}`}
                      className={cn(
                        buttonVariants({ variant: 'secondary', size: 'sm' }),
                        'max-sm:min-h-[40px]',
                      )}
                    >
                      在高频错题查看
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                    <Button
                      size="sm"
                      variant="brand"
                      loading={studentMistakesQuery.isLoading}
                      disabled={!studentMistakesQuery.isLoading && profileItems.length === 0}
                      className="max-sm:min-h-[40px]"
                      onClick={() => setPrintMode(true)}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      打印错题巩固卷
                    </Button>
                  </>
                )}
              </div>
            ) : null
          }
        >
          {studentMistakesQuery.isLoading ? (
            <div className="space-y-3 p-5">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </div>
          ) : studentMistakesQuery.isError ? (
            <div className="flex flex-col items-center justify-center gap-3 px-5 py-12 text-center text-xs text-[var(--verdict-wrong)]">
              <AlertCircle className="h-6 w-6" />
              <p>加载学生错题档案失败：{(studentMistakesQuery.error as Error).message}</p>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                onClick={() => void studentMistakesQuery.refetch()}
              >
                重试
              </Button>
            </div>
          ) : !profileData ? null : printMode ? (
            <WorksheetPrintBody
              heading={studentWorksheetHeading}
              subtitle={`共 ${profileItems.length} 题 · 学生：${profileData.displayName || profileData.studentUsername} · 日期：____________`}
              items={profileItems.map(
                (item): PrintableWorksheetItem => ({
                  key: item.questionResultId,
                  title: item.title,
                  metaLabel: `（${item.batchTitle} · ${formatQuestionHeading(item.questionNo)}）`,
                  questionId: item.questionId,
                  stemLatex: item.stemLatex,
                  figureImageUrl: item.figureImageUrl,
                  figureSvg: item.figureSvg,
                  figureMode: item.figureMode,
                  figureKind: item.figureKind,
                  structuredOptions: item.structuredOptions,
                  optionsJson: item.optionsJson,
                  optionLayout: item.optionLayout,
                  parts: item.parts,
                  studentWrongLatex: item.studentWrongLatex,
                  studentWrongLabel: '原错解',
                  analysisLatex: item.analysisLatex,
                }),
              )}
              includeAnswers={printWithAnswers}
            />
          ) : (
            <div data-slot="student-mistake-profile" className="divide-y divide-[var(--border-default)]">
              {/* 顶部汇总统计条（1px 细线分隔，零框套框） */}
              <div
                data-slot="student-mistake-summary"
                className="grid grid-cols-3 divide-x divide-[var(--border-default)] bg-[var(--bg-subtle)]"
              >
                <div className="px-4 py-3.5">
                  <p className="text-[11px] font-medium text-[var(--ink-secondary)]">累计错题</p>
                  <p className="mt-1 font-mono-data text-xl font-bold tabular-nums text-[var(--ink-primary)]">
                    {profileData.summary.totalCount}
                  </p>
                </div>
                <div className="px-4 py-3.5">
                  <p className="text-[11px] font-medium text-[var(--ink-secondary)]">已订正</p>
                  <p className="mt-1 font-mono-data text-xl font-bold tabular-nums text-[var(--verdict-correct)]">
                    {profileData.summary.correctedCount}
                    {profileData.summary.masteredCount > 0 && (
                      <span className="ml-1.5 font-sans text-[11px] font-normal text-[var(--ink-muted)]">
                        含已掌握 {profileData.summary.masteredCount}
                      </span>
                    )}
                  </p>
                </div>
                <div className="px-4 py-3.5">
                  <p className="text-[11px] font-medium text-[var(--ink-secondary)]">待订正</p>
                  <p
                    className={cn(
                      'mt-1 font-mono-data text-xl font-bold tabular-nums',
                      profileData.summary.pendingCount > 0
                        ? 'text-[var(--verdict-wrong)]'
                        : 'text-[var(--ink-primary)]',
                    )}
                  >
                    {profileData.summary.pendingCount}
                  </p>
                </div>
              </div>

              {profileItems.length === 0 ? (
                <div className="px-5 py-12 text-center">
                  <p className="text-sm font-medium text-[var(--ink-primary)]">本班暂无错题记录</p>
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">
                    该生在本班已批改的作业或测评中暂无错题，或答卷尚未关联至学生账号。
                  </p>
                </div>
              ) : (
                <ol
                  aria-label="学生错题列表"
                  className="divide-y divide-[var(--border-default)] bg-[var(--bg-surface)]"
                >
                  {profileItems.map((item, idx) => {
                    const subHref = buildStudentSubmissionHref(item);
                    const aiVerdictUi = item.latestAiVerdict
                      ? reviewVerdictMeta(item.latestAiVerdict)
                      : null;
                    return (
                      <li key={item.questionResultId} className="p-5 space-y-3">
                        {/* 题头与订正/AI 复批状态 */}
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="text-xs leading-snug text-[var(--ink-primary)]">
                              <span className="font-mono-data font-bold">
                                {idx + 1}. {formatQuestionHeading(item.questionNo)}
                              </span>
                              {item.title &&
                              item.title !== formatQuestionHeading(item.questionNo) &&
                              item.title !== `第 ${item.questionNo} 题` ? (
                                <span className="font-semibold"> · {item.title}</span>
                              ) : null}
                            </p>

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--ink-secondary)]">
                              <span className="font-mono-data">
                                得分 {formatScore(item.score)} / {formatScore(item.maxScore)}
                              </span>
                              <span className="inline-flex flex-wrap items-center gap-1">
                                <span>所属测评：</span>
                                <Link
                                  to={subHref}
                                  className="inline-flex max-sm:min-h-[40px] max-sm:inline-flex max-sm:items-center items-center gap-1 rounded-[3px] font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                                >
                                  <span>{item.batchTitle}</span>
                                  {item.page ? <span className="font-mono-data">（P{item.page}）</span> : null}
                                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                </Link>
                              </span>
                              <span className="font-mono-data text-[var(--ink-muted)]">
                                {formatDateTime(item.createdAt)}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            {!item.returned ? (
                              <Badge tone="neutral">未发还学生</Badge>
                            ) : item.studentMastered ? (
                              <Badge tone="correct">学生已掌握</Badge>
                            ) : item.studentCorrected ? (
                              <Badge tone="info">已订正 {item.correctionCount} 次</Badge>
                            ) : (
                              <Badge tone="review">待学生订正</Badge>
                            )}
                            {aiVerdictUi && (
                              <span
                                className={cn(
                                  'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium leading-4',
                                  aiVerdictUi.badgeClass,
                                )}
                              >
                                {aiVerdictUi.label}
                              </span>
                            )}
                          </div>
                        </div>

                        {/* 原题题干、配图、选项与复合小问 */}
                        <CompositeQuestionView
                          questionId={item.questionId}
                          stemLatex={item.stemLatex}
                          emptyStemFallback="（原题题干暂缺，请点击所属测评查看原答卷）"
                          stemClassName="text-sm leading-relaxed text-[var(--ink-primary)]"
                          figureImageUrl={item.figureImageUrl}
                          figureSvg={item.figureSvg}
                          figureMode={item.figureMode}
                          figureKind={item.figureKind}
                          structuredOptions={item.structuredOptions}
                          optionsJson={item.optionsJson}
                          optionLayout={item.optionLayout}
                          parts={item.parts}
                        />

                        {/* 学生当时错误作答 */}
                        {item.studentWrongLatex && (
                          <div className="border-l-2 border-[var(--verdict-wrong)] pl-3 text-xs space-y-0.5">
                            <p className="font-semibold text-[var(--verdict-wrong)]">当时错误作答</p>
                            <div className="text-[var(--ink-primary)]">
                              <MathText text={item.studentWrongLatex} />
                            </div>
                          </div>
                        )}

                        {/* 学生端订正与 AI 复批状态详情 */}
                        {(item.studentCorrected || item.latestAiSummary || item.latestCorrectionNote) && (
                          <div className="border-l-2 border-[var(--verdict-correct)] pl-3 text-xs space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-[var(--verdict-correct)]">
                                学生订正记录
                              </span>
                              {item.latestCorrectionHasImage && (
                                <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--ink-secondary)]">
                                  <ImageIcon className="h-3 w-3" aria-hidden="true" />
                                  含手写订正图
                                </span>
                              )}
                              {item.latestCorrectionAt && (
                                <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                                  {formatDateTime(item.latestCorrectionAt)}
                                </span>
                              )}
                            </div>
                            {item.latestCorrectionNote && (
                              <div className="text-[var(--ink-primary)]">
                                <MathText text={item.latestCorrectionNote} />
                              </div>
                            )}
                            {item.latestAiSummary && (
                              <div className="text-[11px] text-[var(--ink-secondary)]">
                                <span className="font-medium text-[var(--ink-primary)]">AI 复批反馈：</span>
                                <MathText text={item.latestAiSummary} />
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* 学生专属错题巩固卷打印 Portal */}
      {typeof document !== 'undefined' &&
        profileStudent &&
        printMode &&
        profileData &&
        createPortal(
          <div className="print-only-worksheet">
            <WorksheetPrintBody
              heading={studentWorksheetHeading}
              subtitle={`共 ${profileItems.length} 题 · 学生：${profileData.displayName || profileData.studentUsername} · 日期：____________`}
              items={profileItems.map(
                (item): PrintableWorksheetItem => ({
                  key: `print-stu-${item.questionResultId}`,
                  title: item.title,
                  metaLabel: `（${item.batchTitle} · ${formatQuestionHeading(item.questionNo)}）`,
                  questionId: item.questionId,
                  stemLatex: item.stemLatex,
                  figureImageUrl: item.figureImageUrl,
                  figureSvg: item.figureSvg,
                  figureMode: item.figureMode,
                  figureKind: item.figureKind,
                  structuredOptions: item.structuredOptions,
                  optionsJson: item.optionsJson,
                  optionLayout: item.optionLayout,
                  parts: item.parts,
                  studentWrongLatex: item.studentWrongLatex,
                  studentWrongLabel: '原错解',
                  analysisLatex: item.analysisLatex,
                }),
              )}
              includeAnswers={printWithAnswers}
              isPrintPortal
            />
          </div>,
          document.body,
        )}

      {/* 新建班级 */}
      <ModalDialog
        open={createOpen}
        preventClose={createMutation.isPending || createLock.locked}
        onOpenChange={(open) => {
          if (!open && (createMutation.isPending || createLock.locked)) return;
          setCreateOpen(open);
          if (!open) {
            setCreateNameError(undefined);
            setCreateFormError(undefined);
          }
        }}
        title="新建班级"
        footer={
          <DialogActionBar error={createFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={createMutation.isPending || createLock.locked}
              onClick={() => {
                setCreateOpen(false);
                setCreateNameError(undefined);
                setCreateFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="create-class-form"
              variant="primary"
              loading={createMutation.isPending || createLock.locked}
            >
              创建班级
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="create-class-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (createLock.lockedRef.current) return;
            const trimmed = name.trim();
            if (!trimmed) {
              setCreateNameError('请填写班级名称');
              setCreateFormError(undefined);
              schedule(() => document.getElementById('create-class-name')?.focus(), 0);
              return;
            }
            setCreateNameError(undefined);
            setCreateFormError(undefined);
            createLock.trigger(() => createMutation.mutate(trimmed));
          }}
          className="space-y-4"
        >
          <Field id="create-class-name" label="班级名称" required error={createNameError}>
            <Input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (createNameError) setCreateNameError(undefined);
              }}
              placeholder="例如：八年级 3 班"
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 批量录入花名册学生 */}
      <ModalDialog
        open={!!importDraft && importDraft.classId === selectedId}
        preventClose={addStudentsMutation.isPending || addStudentsLock.locked}
        onOpenChange={(open) => {
          if (open || addStudentsMutation.isPending || addStudentsLock.locked) return;
          setImportDraft(null);
          setBulkImportResult(null);
        }}
        title={
          bulkImportResult
            ? `「${activeClass?.name ?? ''}」批量导入结果`
            : `向「${activeClass?.name ?? ''}」录入学生`
        }
        description={
          bulkImportResult
            ? '新建账号需由学生凭一次性激活码或激活链接自主设密（7 天内有效），请勿让学生前往普通注册页重复注册。'
            : '每行输入一个明确的登录账号。已有英文账号可直接入班，新账号将生成一次性激活码。按姓名、学号开户请使用「批量开户」。'
        }
        widthClass={bulkImportResult ? 'max-w-2xl' : 'max-w-lg'}
        footer={
          bulkImportResult ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setBulkImportResult(null)}
              >
                继续录入
              </Button>
              <div className="flex flex-wrap items-center gap-2">
                {bulkImportResult.activations.length > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
                      const lines = bulkImportResult.activations.map((item) => {
                        let fullUrl = item.activateUrlPath;
                        try {
                          fullUrl = new URL(item.activateUrlPath, origin).toString();
                        } catch {
                          fullUrl = `${origin}${item.activateUrlPath}`;
                        }
                        return `${item.username}\t激活码: ${item.activationCode}\t激活链接: ${fullUrl}`;
                      });
                      void copyActivationText(
                        'all',
                        lines.join('\n'),
                        `已复制 ${bulkImportResult.activations.length} 名学生的激活码与链接`,
                      );
                    }}
                  >
                    {copiedActivationKey === 'all' ? (
                      <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    复制全部激活信息
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => {
                    setBulkImportResult(null);
                    setImportDraft(null);
                  }}
                >
                  完成
                </Button>
              </div>
            </div>
          ) : (
            <DialogActionBar error={addStudentsFormError}>
              <Button
                type="button"
                variant="secondary"
                disabled={addStudentsMutation.isPending || addStudentsLock.locked}
                onClick={() => setImportDraft(null)}
              >
                取消
              </Button>
              <Button
                type="submit"
                form="add-class-students-form"
                variant="primary"
                loading={addStudentsMutation.isPending || addStudentsLock.locked}
              >
                确认录入（{parsedBatchStudents.valid.length} 人）
              </Button>
            </DialogActionBar>
          )
        }
      >
        {bulkImportResult ? (
          <div data-slot="bulk-import-result" className="space-y-4 text-xs">
            {bulkImportResult.activations.length > 0 && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--ink-primary)]">
                    新建待激活（{bulkImportResult.activations.length} 人）
                  </span>
                  <span className="text-[11px] text-[var(--verdict-review)]">
                    7 天内一次性有效 · 请发给对应学生设密激活，切勿走普通注册
                  </span>
                </div>
                <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                  {bulkImportResult.activations.map((item) => {
                    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
                    let fullUrl = item.activateUrlPath;
                    try {
                      fullUrl = new URL(item.activateUrlPath, origin).toString();
                    } catch {
                      fullUrl = `${origin}${item.activateUrlPath}`;
                    }
                    const codeKey = `code:${item.username}`;
                    const linkKey = `link:${item.username}`;
                    return (
                      <div
                        key={item.username}
                        data-slot="student-activation-row"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-data font-semibold text-[var(--ink-primary)]">
                              {item.username}
                            </span>
                            <Badge tone="brand">激活码 {item.activationCode}</Badge>
                          </div>
                          <p className="text-[11px] text-[var(--ink-muted)]">
                            有效期至 {formatDateTime(item.expiresAt)}（一次性有效）
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              void copyActivationText(
                                codeKey,
                                item.activationCode,
                                `已复制 ${item.username} 的激活码`,
                              )
                            }
                          >
                            {copiedActivationKey === codeKey ? (
                              <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            复制激活码
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              void copyActivationText(
                                linkKey,
                                fullUrl,
                                `已复制 ${item.username} 的专属激活链接`,
                              )
                            }
                          >
                            {copiedActivationKey === linkKey ? (
                              <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                            ) : (
                              <Link2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                            )}
                            复制激活链接
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {bulkImportResult.addedExisting.length > 0 && (
              <div className="rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 p-3 space-y-1">
                <div className="font-semibold text-[var(--verdict-correct)]">
                  已有账号直接入班（{bulkImportResult.addedExisting.length} 人）
                </div>
                <p className="font-mono-data text-[var(--ink-primary)] break-all">
                  {bulkImportResult.addedExisting.join('、')}
                </p>
              </div>
            )}

            {bulkImportResult.alreadyInClass.length > 0 && (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-1">
                <div className="font-semibold text-[var(--ink-secondary)]">
                  已在班（{bulkImportResult.alreadyInClass.length} 人）
                </div>
                <p className="font-mono-data text-[var(--ink-muted)] break-all">
                  {bulkImportResult.alreadyInClass.join('、')}
                </p>
              </div>
            )}

            {bulkImportResult.failed.length > 0 && (
              <div className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] p-3 space-y-1">
                <div className="font-semibold text-[var(--verdict-wrong)]">
                  导入失败（{bulkImportResult.failed.length} 人）
                </div>
                <ul className="space-y-0.5 text-[var(--verdict-wrong)]">
                  {bulkImportResult.failed.map((f, idx) => (
                    <li key={`${f.username}-${idx}`} className="font-mono-data">
                      {f.username}：{f.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {bulkImportResult.activations.length === 0 &&
              bulkImportResult.addedExisting.length === 0 &&
              bulkImportResult.alreadyInClass.length === 0 &&
              bulkImportResult.failed.length === 0 && (
                <p
                  data-slot="bulk-import-empty-fallback"
                  className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-center text-[var(--ink-secondary)]"
                >
                  本次导入未产生可处理的变更记录。
                </p>
              )}
          </div>
        ) : (
          <form
            id="add-class-students-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (addStudentsLock.lockedRef.current || !importDraft || importDraft.classId !== selectedId) return;
              if (!parsedBatchStudents.valid.length && parsedBatchStudents.invalid.length === 0) {
                setStudentsFieldError('请输入至少一个合法学生用户名');
                setAddStudentsFormError(undefined);
                schedule(() => document.getElementById('add-class-students-text')?.focus(), 0);
                return;
              }
              if (parsedBatchStudents.invalid.length > 0) {
                setStudentsFieldError(
                  `用户名「${parsedBatchStudents.invalid[0]}」格式不合法（请使用中文姓名、学号或英文用户名）`,
                );
                setAddStudentsFormError(undefined);
                schedule(() => document.getElementById('add-class-students-text')?.focus(), 0);
                return;
              }
              setStudentsFieldError(undefined);
              setAddStudentsFormError(undefined);
              addStudentsLock.trigger(() => addStudentsMutation.mutate(
                { classId: importDraft.classId, usernames: parsedBatchStudents.valid },
                {
                  onSuccess: showImportResult,
                  onError: (err) => setAddStudentsFormError(err.message),
                  onSettled: releaseImport,
                },
              ));
            }}
            className="space-y-3"
          >
            <Field id="add-class-students-text" label="学生用户名列表" required error={studentsFieldError}>
              <Textarea
                rows={6}
                value={studentsText}
                onChange={(e) => {
                  if (importDraft) setImportDraft({ ...importDraft, text: e.target.value });
                  if (studentsFieldError) setStudentsFieldError(undefined);
                }}
                placeholder={'zhang_san\nli_si\nwang_wu'}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
                autoFocus
              />
            </Field>
            {studentsText.trim() && (
              <div className="space-y-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-3 font-mono-data">
                  <span className="text-[var(--verdict-correct)]">有效 {parsedBatchStudents.valid.length} 人</span>
                  {parsedBatchStudents.duplicates.length > 0 && (
                    <span className="text-[var(--verdict-review)]">
                      <span>去重 {parsedBatchStudents.duplicates.length} 行</span>，重名请改用学号或追加数字区分
                    </span>
                  )}
                  {parsedBatchStudents.invalid.length > 0 && (
                    <span className="text-[var(--verdict-wrong)]">
                      格式不合法 {parsedBatchStudents.invalid.length} 行
                    </span>
                  )}
                </div>
                {parsedBatchStudents.invalid.length > 0 && (
                  <p className="text-[var(--verdict-wrong)]">
                    不合法标识：{parsedBatchStudents.invalid.slice(0, 5).join('、')}
                    {parsedBatchStudents.invalid.length > 5 ? ' 等' : ''}（请使用中文姓名、学号或英文用户名）
                  </p>
                )}
              </div>
            )}
          </form>
        )}
      </ModalDialog>

      {/* 刷新班级码确认弹窗 */}
      <ConfirmDialog
        open={refreshCodeOpen && Boolean(activeClass)}
        onOpenChange={(open) => {
          if (!open && (refreshClassCodeMutation.isPending || refreshCodeLock.locked)) return;
          setRefreshCodeOpen(open);
          if (!open) setRefreshCodeError(null);
        }}
        title={activeClass ? `确认刷新「${activeClass.name}」的班级码？` : '确认刷新班级码'}
        description={
          activeClass
            ? `刷新后，旧班级码（${activeClass.code}）与旧注册链接将立即失效；已加入学生及历史作业、成绩与错题记录不受影响。`
            : '刷新后，旧班级码与旧注册链接将立即失效，已加入学生及历史作业成绩不受影响。'
        }
        confirmLabel="确认刷新班级码"
        tone="primary"
        loading={refreshClassCodeMutation.isPending || refreshCodeLock.locked}
        error={refreshCodeError}
        onConfirm={() => {
          if (!activeClass || refreshCodeLock.lockedRef.current) return;
          setRefreshCodeError(null);
          refreshCodeLock.trigger(() => refreshClassCodeMutation.mutate(activeClass.id));
        }}
      />

      {/* 移出班级确认弹窗（单人） */}
      <ConfirmDialog
        open={Boolean(removingStudent)}
        onOpenChange={(open) => {
          if (!open && (removeStudentMutation.isPending || removeStudentLock.locked)) return;
          if (!open) {
            setRemovingStudent(null);
            setRemoveStudentError(null);
          }
        }}
        onCloseAutoFocus={(event) => {
          const button = removeStudentTriggerRef.current;
          removeStudentTriggerRef.current = null;
          if (button?.isConnected && !button.disabled) {
            event.preventDefault();
            button.focus({ preventScroll: true });
            return;
          }
          const fallback =
            document.querySelector<HTMLElement>('[aria-label="全选当前花名册"]:not([disabled])') ??
            document.querySelector<HTMLElement>('[aria-label="筛选班级学生"]');
          if (fallback?.isConnected) {
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }
        }}
        title={
          removingStudent
            ? `确认将「${removingStudent.student.username}」移出班级「${removingStudent.className}」？`
            : '确认移出班级'
        }
        description="移出后该生不再收到本班新作业，其历史已交答卷与个人错题记录不受影响；后续可凭 6 位班级码重新加入。"
        confirmLabel="确认移出"
        tone="danger"
        loading={removeStudentMutation.isPending || removeStudentLock.locked}
        error={removeStudentError}
        onConfirm={() => {
          if (!removingStudent || removeStudentLock.lockedRef.current) return;
          setRemoveStudentError(null);
          removeStudentLock.trigger(() => removeStudentMutation.mutate(removingStudent));
        }}
      />

      {/* 批量移出班级确认弹窗 */}
      <ClassRosterBulkDialog removal={rosterBulk} className={activeClass?.name ?? ''} />
    </div>
  );
}
