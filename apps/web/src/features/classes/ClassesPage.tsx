import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  Search,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import type { ClassStudentMistakeItem, User } from '@hongbi/schema';
import {
  api,
  isWeChatBrowser,
  triggerBlobDownload,
  WECHAT_DOWNLOAD_GUIDE,
} from '@/lib/api';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { formatDateTime, formatScore } from '@/lib/format';
import { reviewVerdictMeta } from '@/lib/mistakesApi';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  buildWorksheetMarkdown,
  buildWorksheetTex,
} from '@/features/mistakes/MistakesPage';
import { MathText } from '@/components/MathText';
import { QuestionFigure } from '@/components/QuestionFigure';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Skeleton, Switch } from '@/components/ui/controls';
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
import { cn } from '@/components/ui/utils';
import { useToast } from '@/app/providers';

const USERNAME_RE = /^[a-z0-9_.-]{3,64}$/;

function buildStudentSubmissionHref(item: ClassStudentMistakeItem): string {
  const params = new URLSearchParams();
  params.set('resultId', item.questionResultId);
  if (item.page && Number.isInteger(item.page) && item.page >= 1) {
    params.set('page', String(item.page));
  }
  return `/batches/${encodeURIComponent(item.batchId)}/submissions/${encodeURIComponent(item.submissionId)}?${params.toString()}`;
}

function downloadStudentWorksheet(
  filename: string,
  content: string,
): { ok: true } | { ok: false; error: string } {
  if (isWeChatBrowser()) {
    return { ok: false, error: WECHAT_DOWNLOAD_GUIDE };
  }
  try {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, filename);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || '导出失败，请稍后重试' };
  }
}

export function ClassesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlClassId = parseIdParam(searchParams.get('classId'));

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(urlClassId);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>(() =>
    searchParams.get('classId') ? 'detail' : 'list',
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [createNameError, setCreateNameError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const createLock = useSubmitLock();

  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [copiedLinkCode, setCopiedLinkCode] = useState<string | null>(null);

  const [addStudentsOpen, setAddStudentsOpen] = useState(false);
  const [studentsText, setStudentsText] = useState('');
  const [studentsFieldError, setStudentsFieldError] = useState<string>();
  const [addStudentsFormError, setAddStudentsFormError] = useState<string>();
  const addStudentsLock = useSubmitLock();
  const [studentSearch, setStudentSearch] = useState('');

  // 移出班级学生确认框
  const [removingStudent, setRemovingStudent] = useState<User | null>(null);
  const [removeStudentError, setRemoveStudentError] = useState<string | null>(null);
  const removeStudentLock = useSubmitLock();

  // 按学生穿透查看个人错题与订正档案抽屉 + 专属巩固卷打印
  const [profileStudent, setProfileStudent] = useState<User | null>(null);
  const [printMode, setPrintMode] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);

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
      if (!USERNAME_RE.test(token)) {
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

  // 切换班级时清空名册搜索词并关闭旧班级学生档案抽屉
  useEffect(() => {
    setStudentSearch('');
    setProfileStudent(null);
    setPrintMode(false);
  }, [selectedId]);

  const studentsQuery = useQuery({
    queryKey: ['class', selectedId, 'students'],
    queryFn: () => api.listClassStudents(selectedId!),
    enabled: Boolean(selectedId),
  });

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
      setNarrowPane('detail');
      push(`已创建班级「${created.name}」，班级码：${created.code}`, 'success');
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => createLock.release(),
  });

  const addStudentsMutation = useMutation({
    mutationFn: (validUsernames: string[]) =>
      api.addClassStudents(selectedId!, {
        students: validUsernames.map((username) => ({ username })),
      }),
    onSuccess: (added) => {
      void queryClient.invalidateQueries({ queryKey: ['class', selectedId, 'students'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      setAddStudentsOpen(false);
      setStudentsText('');
      setStudentsFieldError(undefined);
      setAddStudentsFormError(undefined);
      push(`已向班级花名册录入 ${added.length} 名学生`, 'success');
    },
    onError: (err) => setAddStudentsFormError((err as Error).message),
    onSettled: () => addStudentsLock.release(),
  });

  const removeStudentMutation = useMutation({
    mutationFn: (student: User) => assignmentsApi.removeClassStudent(selectedId!, student.id),
    onSuccess: (_data, student) => {
      void queryClient.invalidateQueries({ queryKey: ['class', selectedId, 'students'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes', selectedId, student.id] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      if (profileStudent?.id === student.id) {
        setProfileStudent(null);
        setPrintMode(false);
      }
      setRemovingStudent(null);
      setRemoveStudentError(null);
      push(`已将「${student.username}」移出班级`, 'success');
    },
    onError: (err) => setRemoveStudentError((err as Error).message),
    onSettled: () => removeStudentLock.release(),
  });

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      push(`已复制班级码 ${code}`, 'success');
      window.setTimeout(() => setCopiedCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制班级码：${code}`, 'info');
    }
  };

  const copyRegisterLink = async (code: string) => {
    const registerUrl = `${window.location.origin}/login?mode=register&code=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(registerUrl);
      setCopiedLinkCode(code);
      push('已复制学生一键注册链接，可直接发到班级群', 'success');
      window.setTimeout(() => setCopiedLinkCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制学生注册链接：${registerUrl}`, 'info');
    }
  };

  const handleSelectClass = (classId: string) => {
    setLocalSelectedId(classId);
    setNarrowPane('detail');
    patchSearchParams(setSearchParams, { classId, tab: null, assignmentId: null });
  };

  const activeClass = classes.find((c) => c.id === selectedId) ?? null;
  const effectiveNarrowPane = activeClass ? narrowPane : 'list';
  const students = studentsQuery.data ?? [];
  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) => s.username.toLowerCase().includes(q));
  }, [students, studentSearch]);

  const profileData = studentMistakesQuery.data;
  const profileItems = profileData?.items ?? [];
  const studentWorksheetHeading =
    activeClass && profileStudent
      ? `${activeClass.name} · ${profileStudent.username} 专属错题巩固卷`
      : '学生专属错题巩固卷';

  return (
    <div className="flex h-full overflow-hidden" data-narrow-pane={effectiveNarrowPane}>
      <aside
        data-slot="classes-list-pane"
        className={cn(
          'w-full shrink-0 flex-col border-[var(--border-default)] bg-[var(--bg-surface)] lg:w-72 lg:border-r',
          effectiveNarrowPane === 'detail' ? 'hidden lg:flex' : 'flex',
        )}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-default)] px-4 py-3.5">
          <h1 className="font-display text-base font-semibold text-[var(--ink-primary)]">
            班级与花名册
          </h1>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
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

        <div className="flex-1 divide-y divide-[var(--border-default)] overflow-y-auto">
          {classesQuery.isLoading ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              加载中…
            </div>
          ) : classesQuery.isError ? (
            <div className="space-y-2 p-4 text-center text-xs text-[var(--verdict-wrong)]">
              <p>加载失败：{(classesQuery.error as Error).message}</p>
              <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
                重试
              </Button>
            </div>
          ) : classes.length === 0 ? (
            <p className="p-5 text-center text-xs text-[var(--ink-muted)]">
              还没有班级，点击右上角新建。
            </p>
          ) : (
            classes.map((cls) => {
              const active = cls.id === selectedId;
              return (
                <button
                  key={cls.id}
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => handleSelectClass(cls.id)}
                  className={cn(
                    'w-full px-4 py-3 max-sm:min-h-[48px] text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]',
                    active
                      ? 'bg-[var(--brand-tint)] shadow-[inset_2px_0_0_var(--brand)]'
                      : 'hover:bg-[var(--bg-subtle)]',
                  )}
                >
                  <p
                    className={cn(
                      'truncate text-xs font-semibold',
                      active ? 'text-[var(--brand-ink)]' : 'text-[var(--ink-primary)]',
                    )}
                  >
                    {cls.name}
                  </p>
                  <p className="mt-1 font-mono-data text-[11px] text-[var(--ink-muted)]">
                    班级码：{cls.code}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <div
        data-slot="classes-detail-pane"
        className={cn(
          'min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-4 lg:p-7',
          effectiveNarrowPane === 'list' ? 'hidden lg:block' : 'block',
        )}
      >
        {!activeClass ? (
          <div className="flex h-full items-center justify-center">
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
          <div className="mx-auto max-w-5xl space-y-5">
            <div className="flex items-center justify-between gap-2 lg:hidden">
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                onClick={() => setNarrowPane('list')}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                返回班级列表
              </Button>
              <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
                共 {classes.length} 个班级
              </span>
            </div>

            {/* 班级头部与 6 位班级码分享条 */}
            <section className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                <div className="min-w-0">
                  <h2 className="font-serif text-lg font-semibold text-[var(--ink-primary)]">
                    {activeClass.name}
                  </h2>
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">
                    创建于 {formatDateTime(activeClass.createdAt)} · 共{' '}
                    <span className="font-mono-data tabular-nums text-[var(--ink-primary)]">
                      {studentsQuery.isSuccess ? students.length : '—'}
                    </span>{' '}
                    名学生
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to={`/batches?classId=${encodeURIComponent(activeClass.id)}`}
                    className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'max-sm:min-h-[40px]')}
                  >
                    查看本班作业与阅卷
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                  <Button
                    size="sm"
                    variant="brand"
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
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-sm:min-h-[40px]"
                    onClick={() => {
                      setStudentsFieldError(undefined);
                      setAddStudentsFormError(undefined);
                      setAddStudentsOpen(true);
                    }}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    批量录入学生
                  </Button>
                </div>
              </div>

              <div
                data-slot="class-code-share-bar"
                className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3"
              >
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <div className="flex items-baseline gap-2.5">
                    <span className="text-[11px] font-medium text-[var(--ink-muted)]">6 位班级码</span>
                    <span className="font-mono-data text-xl font-bold tracking-[0.2em] text-[var(--brand)]">
                      {activeClass.code}
                    </span>
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)]">
                    发到班级群，学生凭码自助注册并加入本班
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-sm:min-h-[40px]"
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
                    variant="primary"
                    className="max-sm:min-h-[40px]"
                    onClick={() => void copyRegisterLink(activeClass.code)}
                  >
                    {copiedLinkCode === activeClass.code ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--verdict-correct-border)]" />
                        已复制注册链接
                      </>
                    ) : (
                      <>
                        <Link2 className="h-3.5 w-3.5" />
                        复制学生注册链接
                      </>
                    )}
                  </Button>
                </div>
              </div>
            </section>

            {/* 纯粹学生花名册 + 按学生穿透查个人错题档案 */}
            <section
              data-slot="class-roster-section"
              className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-5 py-3">
                <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                  学生花名册（{studentsQuery.isSuccess ? students.length : '…'}）
                </h3>
                {students.length > 0 && (
                  <div className="relative w-full sm:w-52">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                    <Input
                      value={studentSearch}
                      onChange={(e) => setStudentSearch(e.target.value)}
                      placeholder="筛选学生…"
                      aria-label="筛选班级学生"
                      className="sm:h-7 max-sm:min-h-[40px] pl-8 sm:text-xs max-sm:text-[16px]"
                    />
                  </div>
                )}
              </div>

              {studentsQuery.isLoading ? (
                <div className="space-y-2 p-5">
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                </div>
              ) : studentsQuery.isError ? (
                <div className="flex items-center justify-between px-5 py-4 text-xs text-[var(--verdict-wrong)]">
                  <span className="flex items-center gap-1.5">
                    <AlertCircle className="h-4 w-4" />
                    加载名册失败：{(studentsQuery.error as Error).message}
                  </span>
                  <Button size="sm" variant="secondary" onClick={() => void studentsQuery.refetch()}>
                    重试
                  </Button>
                </div>
              ) : students.length === 0 ? (
                <p className="px-5 py-10 text-center text-xs text-[var(--ink-muted)]">
                  尚无学生记录。可将 6 位班级码或注册链接发到班级群，或点击上方「批量录入学生」快速建立花名册。
                </p>
              ) : filteredStudents.length === 0 ? (
                <p className="px-5 py-8 text-center text-xs text-[var(--ink-muted)]">
                  没有找到匹配「{studentSearch}」的学生。
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                      <tr>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-medium sm:px-5">用户名</th>
                        <th className="whitespace-nowrap px-2 py-2.5 font-medium sm:px-5">账号状态</th>
                        <th className="hidden whitespace-nowrap px-3 py-2.5 font-medium sm:table-cell sm:px-5">加入时间</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 text-right font-medium sm:px-5">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-default)]">
                      {filteredStudents.map((s) => (
                        <tr key={s.id} className="hover:bg-[var(--bg-subtle)]/50">
                          <td className="whitespace-nowrap px-2.5 py-2.5 font-mono-data font-medium text-[var(--ink-primary)] sm:px-5">
                            {s.username}
                          </td>
                          <td className="whitespace-nowrap px-2 py-2.5 sm:px-5">
                            <Badge tone={s.disabled ? 'wrong' : 'correct'}>
                              {s.disabled ? '已停用' : '正常'}
                            </Badge>
                          </td>
                          <td className="hidden whitespace-nowrap px-3 py-2.5 font-mono-data text-[var(--ink-muted)] sm:table-cell sm:px-5">
                            {formatDateTime(s.createdAt)}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-2.5 text-right sm:px-5">
                            <div className="inline-flex items-center justify-end gap-1 sm:gap-1.5">
                              <Button
                                size="sm"
                                variant="secondary"
                                aria-label={`查看错题档案 ${s.username}`}
                                className="whitespace-nowrap max-sm:min-h-[40px] max-sm:px-2.5"
                                onClick={() => {
                                  setPrintMode(false);
                                  setProfileStudent(s);
                                }}
                              >
                                <BookOpen className="h-3.5 w-3.5 text-[var(--brand)]" />
                                查看错题档案
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`移出班级 ${s.username}`}
                                title={`移出班级 ${s.username}`}
                                className="whitespace-nowrap max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]"
                                onClick={() => {
                                  setRemoveStudentError(null);
                                  setRemovingStudent(s);
                                }}
                              >
                                <UserMinus className="h-3.5 w-3.5" />
                                <span className="hidden sm:inline">移出班级</span>
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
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
            setProfileStudent(null);
            setPrintMode(false);
          }
        }}
      >
        <SheetContent
          title={profileStudent ? `${profileStudent.username} · 错题与订正档案` : '学生错题档案'}
          description={
            activeClass
              ? `${activeClass.name} · 仅统计本班测评与作业错题`
              : '仅统计本班测评与作业错题'
          }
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
                      onClick={() => setPrintMode(false)}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      返回档案
                    </Button>
                    <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
                      <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                      <span>含错解与解析</span>
                    </label>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="sm" variant="secondary" className="max-sm:min-h-[40px]">
                          <Download className="h-3.5 w-3.5" />
                          导出
                          <ChevronDown className="h-3 w-3 opacity-70" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onSelect={() => {
                            const res = downloadStudentWorksheet(
                              `${studentWorksheetHeading}.tex`,
                              buildWorksheetTex(profileItems, printWithAnswers, studentWorksheetHeading),
                            );
                            if (!res.ok) push(res.error, 'error');
                          }}
                        >
                          导出 LaTeX (.tex)
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            const res = downloadStudentWorksheet(
                              `${studentWorksheetHeading}.md`,
                              buildWorksheetMarkdown(profileItems, printWithAnswers, studentWorksheetHeading),
                            );
                            if (!res.ok) push(res.error, 'error');
                          }}
                        >
                          导出 Markdown (.md)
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
                      在错题池查看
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
            <div className="print-sheet mx-auto max-w-3xl bg-white p-6 sm:p-8 space-y-6 text-[#18181B]">
              <div className="border-b-2 border-[#18181B] pb-3">
                <h2 className="font-serif text-xl font-bold">
                  {studentWorksheetHeading}
                  {printWithAnswers ? '（含错解与解析版）' : '（重做巩固版）'}
                </h2>
                <p className="mt-1 text-xs text-[var(--ink-muted)]">
                  共 {profileItems.length} 题 · 学生：{profileData.studentUsername} · 日期：____________
                </p>
              </div>
              <ol className="space-y-6">
                {profileItems.map((item, idx) => (
                  <li
                    key={item.questionResultId}
                    className="print-item space-y-2 border-b border-[var(--border-default)] pb-5 last:border-b-0"
                  >
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <span className="font-mono-data">{idx + 1}.</span>
                      <span>{item.title}</span>
                      <span className="font-normal text-xs text-[var(--ink-muted)]">
                        （{item.batchTitle} · 第 {item.questionNo} 题）
                      </span>
                    </div>
                    <div className="text-sm leading-relaxed">
                      <MathText text={item.stemLatex} />
                    </div>
                    {(item.figureImageUrl || item.figureSvg) && (
                      <QuestionFigure
                        imageUrl={item.figureImageUrl}
                        svg={item.figureSvg}
                        mode={item.figureMode}
                      />
                    )}
                    {printWithAnswers ? (
                      <div className="mt-2 space-y-1.5 border-l-2 border-[var(--verdict-correct-border)] pl-3 text-xs">
                        {item.studentWrongLatex && (
                          <div>
                            <span className="font-semibold text-[var(--verdict-wrong)]">原错解：</span>
                            <MathText text={item.studentWrongLatex} />
                          </div>
                        )}
                        {item.analysisLatex && (
                          <div>
                            <span className="font-semibold text-[var(--verdict-correct)]">解析：</span>
                            <MathText text={item.analysisLatex} />
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="h-28 rounded-[4px] border border-dashed border-[var(--border-strong)]" />
                    )}
                  </li>
                ))}
              </ol>
            </div>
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
                                {idx + 1}. 第 {item.questionNo} 题
                              </span>
                              {item.title && item.title !== `第 ${item.questionNo} 题` ? (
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

                        {/* 原题题干与配图 */}
                        <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
                          <MathText text={item.stemLatex} emptyFallback="（原题题干暂缺，请点击所属测评查看原答卷）" />
                        </div>
                        {(item.figureImageUrl || item.figureSvg) && (
                          <QuestionFigure
                            imageUrl={item.figureImageUrl}
                            svg={item.figureSvg}
                            mode={item.figureMode}
                          />
                        )}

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
            <div className="mb-6 border-b-2 border-[#18181B] pb-3">
              <h2 className="font-serif text-xl font-bold">
                {studentWorksheetHeading}
                {printWithAnswers ? '（含错解与解析版）' : '（重做巩固版）'}
              </h2>
              <p className="mt-1 text-xs text-[#52525B]">
                共 {profileItems.length} 题 · 学生：{profileData.studentUsername} · 日期：____________
              </p>
            </div>
            <ol className="space-y-6">
              {profileItems.map((item, idx) => (
                <li
                  key={`print-stu-${item.questionResultId}`}
                  className="print-item space-y-2 border-b border-[#DCE2EC] pb-5 last:border-b-0"
                >
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                    <span className="font-mono-data">{idx + 1}.</span>
                    <span>{item.title}</span>
                    <span className="font-normal text-xs text-[#52525B]">
                      （{item.batchTitle} · 第 {item.questionNo} 题）
                    </span>
                  </div>
                  <div className="text-sm leading-relaxed">
                    <MathText text={item.stemLatex} />
                  </div>
                  {(item.figureImageUrl || item.figureSvg) && (
                    <QuestionFigure
                      imageUrl={item.figureImageUrl}
                      svg={item.figureSvg}
                      mode={item.figureMode}
                    />
                  )}
                  {printWithAnswers ? (
                    <div className="mt-2 space-y-1.5 border-l-2 border-[#1E6B4B] pl-3 text-xs">
                      {item.studentWrongLatex && (
                        <div>
                          <span className="font-semibold text-[#A83A2A]">原错解：</span>
                          <MathText text={item.studentWrongLatex} />
                        </div>
                      )}
                      {item.analysisLatex && (
                        <div>
                          <span className="font-semibold text-[#1E6B4B]">解析：</span>
                          <MathText text={item.analysisLatex} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="h-28 rounded-[4px] border border-dashed border-[#BFC9D9]" />
                  )}
                </li>
              ))}
            </ol>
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
              window.setTimeout(() => document.getElementById('create-class-name')?.focus(), 0);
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
        open={addStudentsOpen}
        preventClose={addStudentsMutation.isPending || addStudentsLock.locked}
        onOpenChange={(open) => {
          if (!open && (addStudentsMutation.isPending || addStudentsLock.locked)) return;
          setAddStudentsOpen(open);
          if (!open) {
            setStudentsFieldError(undefined);
            setAddStudentsFormError(undefined);
          }
        }}
        title={`向「${activeClass?.name ?? ''}」录入学生`}
        description="每行输入一个学生标识（3–64 位小写字母/数字/下划线/点/短横线，如 zhang_san、stu_001），不存在的账号会自动创建并加入班级。"
        footer={
          <DialogActionBar error={addStudentsFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={addStudentsMutation.isPending || addStudentsLock.locked}
              onClick={() => {
                setAddStudentsOpen(false);
                setStudentsFieldError(undefined);
                setAddStudentsFormError(undefined);
              }}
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
        }
      >
        <form
          id="add-class-students-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (addStudentsLock.lockedRef.current || !selectedId) return;
            if (!parsedBatchStudents.valid.length && parsedBatchStudents.invalid.length === 0) {
              setStudentsFieldError('请输入至少一个合法学生用户名');
              setAddStudentsFormError(undefined);
              window.setTimeout(() => document.getElementById('add-class-students-text')?.focus(), 0);
              return;
            }
            if (parsedBatchStudents.invalid.length > 0) {
              setStudentsFieldError(
                `用户名「${parsedBatchStudents.invalid[0]}」格式不合法（需 3–64 位小写字母、数字或 _ . -）`,
              );
              setAddStudentsFormError(undefined);
              window.setTimeout(() => document.getElementById('add-class-students-text')?.focus(), 0);
              return;
            }
            setStudentsFieldError(undefined);
            setAddStudentsFormError(undefined);
            addStudentsLock.trigger(() => addStudentsMutation.mutate(parsedBatchStudents.valid));
          }}
          className="space-y-3"
        >
          <Field id="add-class-students-text" label="学生用户名列表" required error={studentsFieldError}>
            <Textarea
              rows={6}
              value={studentsText}
              onChange={(e) => {
                setStudentsText(e.target.value);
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
                    去重 {parsedBatchStudents.duplicates.length} 行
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
                  {parsedBatchStudents.invalid.length > 5 ? ' 等' : ''}（须 3–64 位小写字母/数字/._-）
                </p>
              )}
            </div>
          )}
        </form>
      </ModalDialog>

      {/* 移出班级确认弹窗 */}
      <ConfirmDialog
        open={Boolean(removingStudent)}
        onOpenChange={(open) => {
          if (!open && (removeStudentMutation.isPending || removeStudentLock.locked)) return;
          if (!open) {
            setRemovingStudent(null);
            setRemoveStudentError(null);
          }
        }}
        title={removingStudent ? `确认将「${removingStudent.username}」移出班级？` : '确认移出班级'}
        description={`移出后该学生将不再属于「${activeClass?.name ?? ''}」，历史已交作业与错题记录仍会保留；学生后续可凭 6 位班级码重新加入。`}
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
    </div>
  );
}
