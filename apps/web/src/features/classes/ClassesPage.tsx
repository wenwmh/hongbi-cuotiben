import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  BookOpenCheck,
  Check,
  Copy,
  Link2,
  Plus,
  Search,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import type { User } from '@hongbi/schema';
import { api } from '@/lib/api';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { formatDateTime } from '@/lib/format';
import { parseEnumParam, parseIdParam, patchSearchParams } from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Skeleton } from '@/components/ui/controls';
import {
  Badge,
  Button,
  Card,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/components/ui/utils';
import { useToast } from '@/app/providers';
import { ClassAssignmentsPanel } from './ClassAssignmentsPanel';

const USERNAME_RE = /^[a-z0-9_.-]{3,64}$/;
type ClassDetailTab = 'assignments' | 'roster';
const DETAIL_TABS: readonly ClassDetailTab[] = ['assignments', 'roster'];

export function ClassesPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlClassId = parseIdParam(searchParams.get('classId'));
  const activeTab = parseEnumParam(searchParams.get('tab'), DETAIL_TABS, 'assignments');
  const selectedAssignmentId = parseIdParam(searchParams.get('assignmentId'));

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(urlClassId);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>(() =>
    searchParams.get('classId') || searchParams.get('assignmentId') ? 'detail' : 'list',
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
      patchSearchParams(setSearchParams, { classId: null, assignmentId: null });
    }
  }, [classesQuery.isSuccess, urlClassId, classes, setSearchParams]);

  // 切换班级时清空名册搜索词
  useEffect(() => {
    setStudentSearch('');
  }, [selectedId]);

  const studentsQuery = useQuery({
    queryKey: ['class', selectedId, 'students'],
    queryFn: () => api.listClassStudents(selectedId!),
    enabled: Boolean(selectedId),
  });

  // 与 ClassAssignmentsPanel 共享缓存，用于展示 Tab 上的作业数
  const classAssignmentsCountQuery = useQuery({
    queryKey: ['assignments', selectedId],
    queryFn: () => assignmentsApi.listAssignments(selectedId!),
    enabled: Boolean(selectedId),
  });

  const createMutation = useMutation({
    mutationFn: (trimmedName: string) => api.createClass({ name: trimmedName }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['classes'] });
      setCreateOpen(false);
      setName('');
      setCreateNameError(undefined);
      setCreateFormError(undefined);
      setLocalSelectedId(created.id);
      patchSearchParams(setSearchParams, { classId: created.id, assignmentId: null });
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
      void queryClient.invalidateQueries({ queryKey: ['assignments', selectedId] });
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
      void queryClient.invalidateQueries({ queryKey: ['assignments', selectedId] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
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
    patchSearchParams(setSearchParams, { classId, assignmentId: null });
  };

  const handleChangeTab = (next: ClassDetailTab) => {
    patchSearchParams(setSearchParams, {
      tab: next === 'assignments' ? null : next,
      ...(next === 'roster' ? { assignmentId: null } : {}),
    });
  };

  const handleSelectAssignment = (assignmentId: string | null) => {
    patchSearchParams(setSearchParams, {
      ...(selectedId ? { classId: selectedId } : {}),
      tab: null,
      assignmentId,
    });
  };

  const activeClass = classes.find((c) => c.id === selectedId) ?? null;
  const effectiveNarrowPane = activeClass ? narrowPane : 'list';
  const students = studentsQuery.data ?? [];
  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) => s.username.toLowerCase().includes(q));
  }, [students, studentSearch]);

  return (
    <div className="flex h-full overflow-hidden" data-narrow-pane={effectiveNarrowPane}>
      <aside
        data-slot="classes-list-pane"
        className={cn(
          'w-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] lg:w-72',
          effectiveNarrowPane === 'detail' ? 'hidden lg:flex' : 'flex',
        )}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-default)] px-4 py-3.5">
          <h1 className="font-display text-base font-semibold">班级与作业</h1>
          <Button
            size="sm"
            variant="secondary"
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

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {classesQuery.isLoading ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              加载中…
            </div>
          ) : classesQuery.isError ? (
            <div className="p-4 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
              <p>加载失败：{(classesQuery.error as Error).message}</p>
              <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
                重试
              </Button>
            </div>
          ) : classes.length === 0 ? (
            <p className="p-4 text-center text-xs text-[var(--ink-muted)]">还没有班级，点击右上角新建。</p>
          ) : (
            classes.map((cls) => {
              const active = cls.id === selectedId;
              return (
                <button
                  key={cls.id}
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => handleSelectClass(cls.id)}
                  className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                    active
                      ? 'border-[var(--brand)] bg-[var(--verdict-wrong-tint)]/45'
                      : 'border-transparent hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <p className="truncate text-xs font-semibold text-[var(--ink-primary)]">{cls.name}</p>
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
          'min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-4 lg:p-6',
          effectiveNarrowPane === 'list' ? 'hidden lg:block' : 'block',
        )}
      >
        {!activeClass ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<Users className="h-7 w-7" />}
              title="选择或新建一个班级"
              description="创建班级后可分享 6 位班级码让学生自助注册进班，一站式发布班级作业、批量送批与统一发还。"
              action={
                <Button
                  variant="primary"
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
              <Button size="sm" variant="secondary" onClick={() => setNarrowPane('list')}>
                <ArrowLeft className="h-3.5 w-3.5" />
                返回班级列表
              </Button>
              <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
                共 {classes.length} 个班级
              </span>
            </div>

            {/* 班级头部卡片 + 6 位班级码与学生注册链接分享区 */}
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                <div className="min-w-0">
                  <h2 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
                    {activeClass.name}
                  </h2>
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">
                    创建于 {formatDateTime(activeClass.createdAt)} · 共{' '}
                    <span className="font-mono-data tabular-nums">
                      {studentsQuery.isSuccess ? students.length : '—'}
                    </span>{' '}
                    名学生
                  </p>
                </div>

                {/* 始终在选中班级头部直接可达，保证跨 Tab 与既有测试 100% 兼容 */}
                <Button
                  size="sm"
                  variant="secondary"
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
                    onClick={() => void copyRegisterLink(activeClass.code)}
                  >
                    {copiedLinkCode === activeClass.code ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-300" />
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
            </Card>

            {/* 分段切换：班级作业 vs 学生花名册 */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedControl<ClassDetailTab>
                aria-label="班级工作台视图切换"
                value={activeTab}
                onValueChange={handleChangeTab}
                size="md"
                options={[
                  {
                    value: 'assignments',
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <BookOpenCheck className="h-3.5 w-3.5" />
                        <span>班级作业</span>
                        {classAssignmentsCountQuery.isSuccess && (
                          <span className="font-mono-data text-[11px] opacity-75">
                            {classAssignmentsCountQuery.data.length}
                          </span>
                        )}
                      </span>
                    ),
                  },
                  {
                    value: 'roster',
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <Users className="h-3.5 w-3.5" />
                        <span>学生花名册</span>
                        {studentsQuery.isSuccess && (
                          <span className="font-mono-data text-[11px] opacity-75">
                            {students.length}
                          </span>
                        )}
                      </span>
                    ),
                  },
                ]}
              />
            </div>

            {activeTab === 'assignments' ? (
              <ClassAssignmentsPanel
                classId={activeClass.id}
                classOwnerId={activeClass.ownerId}
                className={activeClass.name}
                selectedAssignmentId={selectedAssignmentId}
                onSelectAssignment={handleSelectAssignment}
              />
            ) : (
              <Card className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-5 py-3">
                  <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                    学生花名册（{studentsQuery.isSuccess ? students.length : '…'}）
                  </h3>
                  {students.length > 0 && (
                    <div className="relative w-full sm:w-48">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                      <Input
                        value={studentSearch}
                        onChange={(e) => setStudentSearch(e.target.value)}
                        placeholder="筛选学生…"
                        className="h-7 pl-8 text-xs"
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
                  <p className="px-5 py-8 text-center text-xs text-[var(--ink-muted)]">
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
                          <th className="px-5 py-2.5">用户名</th>
                          <th className="px-5 py-2.5">账号状态</th>
                          <th className="px-5 py-2.5">创建时间</th>
                          <th className="px-5 py-2.5 text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-default)]">
                        {filteredStudents.map((s) => (
                          <tr key={s.id} className="hover:bg-[var(--bg-subtle)]/40">
                            <td className="px-5 py-2.5 font-mono-data font-medium text-[var(--ink-primary)]">
                              {s.username}
                            </td>
                            <td className="px-5 py-2.5">
                              <Badge tone={s.disabled ? 'wrong' : 'correct'}>
                                {s.disabled ? '已停用' : '正常'}
                              </Badge>
                            </td>
                            <td className="px-5 py-2.5 font-mono-data text-[var(--ink-muted)]">
                              {formatDateTime(s.createdAt)}
                            </td>
                            <td className="px-5 py-2.5 text-right">
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`移出班级 ${s.username}`}
                                className="text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]"
                                onClick={() => {
                                  setRemoveStudentError(null);
                                  setRemovingStudent(s);
                                }}
                              >
                                <UserMinus className="h-3.5 w-3.5" />
                                移出班级
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            )}
          </div>
        )}
      </div>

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
              className="font-mono-data text-xs"
              autoFocus
            />
          </Field>
          {studentsText.trim() && (
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px] space-y-1">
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
