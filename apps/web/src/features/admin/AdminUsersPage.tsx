import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { newUser, type User } from '@hongbi/schema';
import { KeyRound, Search, ShieldCheck, UserPlus, Users, X } from 'lucide-react';
import { api } from '@/lib/api';
import { formatDateTime, formatUsd } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  Badge,
  Button,
  Card,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
} from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';

type Role = User['role'];
type RoleFilter = 'all' | Role;

const ROLE_LABELS: Record<Role, string> = {
  admin: '管理员',
  teacher: '教师',
  student: '学生',
};

function buildRoleChangeConfirmation(username: string, fromRole: Role, toRole: Role): {
  title: string;
  description: string;
} {
  const transition = `${ROLE_LABELS[fromRole]} → ${ROLE_LABELS[toRole]}`;
  let impactDetail = '';
  if (toRole === 'admin') {
    impactDetail = '管理员拥有账号治理与全校 AI 引擎配置权限。';
  } else if (fromRole === 'admin') {
    impactDetail = '撤销管理员身份后，该账号将无法继续访问系统管理后台与全校 AI 引擎配置。';
  } else if (fromRole === 'teacher' && toRole === 'student') {
    impactDetail =
      '降级为学生后将失去教师阅卷、试卷/题库与班级管理权限；其名下既有班级、作业与试卷资源将保留在系统中，但本人无法再以教师身份管理。';
  } else if (fromRole === 'student' && toRole === 'teacher') {
    impactDetail = '升级为教师后将获得创建班级、布置作业与整卷阅卷权限，默认进入教师工作台。';
  }
  return {
    title: `确认变更「${username}」的角色（${transition}）？`,
    description: `${impactDetail}变更角色后该账号现有登录会话将立即吊销，需重新登录生效。`,
  };
}

export function AdminUsersPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [newUserOpen, setNewUserOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<Role>('teacher');
  const [newUserFieldErrors, setNewUserFieldErrors] = useState<{
    username?: string;
    password?: string;
  }>({});
  const [newUserFormError, setNewUserFormError] = useState<string>();
  const newUserLock = useSubmitLock();

  const [resetPasswordUserId, setResetPasswordUserId] = useState<string | null>(null);
  const [resetPasswordText, setResetPasswordText] = useState('');
  const [resetPasswordFieldError, setResetPasswordFieldError] = useState<string>();
  const [resetPasswordFormError, setResetPasswordFormError] = useState<string>();
  const resetPasswordLock = useSubmitLock();

  const [pendingUserAction, setPendingUserAction] = useState<{
    id: string;
    username: string;
    title: string;
    description: string;
    body: { role?: Role; disabled?: boolean };
  } | null>(null);
  const [pendingUserActionError, setPendingUserActionError] = useState<string>();
  const pendingUserActionLock = useSubmitLock();

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const usersQuery = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: api.listUsers,
  });

  useEffect(() => {
    if (searchParams.get('action') === 'create') {
      setNewUserFieldErrors({});
      setNewUserFormError(undefined);
      setNewUserOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const invalidateAdminUserCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
  };

  const createUserMutation = useMutation({
    mutationFn: (vars: { username: string; password: string; role: Role }) =>
      api.createUser(vars),
    onSuccess: (u) => {
      invalidateAdminUserCaches();
      setNewUserOpen(false);
      setNewUsername('');
      setNewPassword('');
      setNewUserFieldErrors({});
      setNewUserFormError(undefined);
      push(`已创建账号「${u.username}」`, 'success');
    },
    onError: (err) => setNewUserFormError((err as Error).message),
    onSettled: () => newUserLock.release(),
  });

  const patchUserMutation = useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: { role?: Role; disabled?: boolean; password?: string };
      source?: 'resetPassword' | 'confirmAction' | 'inline';
    }) => api.updateUser(id, body),
    onSuccess: (_data, vars) => {
      invalidateAdminUserCaches();
      if (vars.source === 'resetPassword') {
        setResetPasswordUserId(null);
        setResetPasswordText('');
        setResetPasswordFieldError(undefined);
        setResetPasswordFormError(undefined);
      } else if (vars.source === 'confirmAction') {
        setPendingUserAction(null);
        setPendingUserActionError(undefined);
      }
      push('账号变更已生效（关联会话已自动吊销）', 'success');
    },
    onError: (err, vars) => {
      const msg = (err as Error).message;
      if (vars.source === 'resetPassword') setResetPasswordFormError(msg);
      else if (vars.source === 'confirmAction') setPendingUserActionError(msg);
      else push(msg, 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (vars.source === 'resetPassword') resetPasswordLock.release();
      else if (vars.source === 'confirmAction') pendingUserActionLock.release();
    },
  });

  const me = meQuery.data;
  const users = usersQuery.data ?? [];

  const roleCounts = useMemo(() => {
    let admin = 0;
    let teacher = 0;
    let student = 0;
    for (const u of users) {
      if (u.role === 'admin') admin += 1;
      else if (u.role === 'teacher') teacher += 1;
      else student += 1;
    }
    return { all: users.length, admin, teacher, student };
  }, [users]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== 'all' && u.role !== roleFilter) return false;
      if (q && !u.username.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [users, roleFilter, searchQuery]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="flex items-center gap-2 font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            <ShieldCheck className="h-5 w-5 text-[var(--brand)]" />
            账号与角色
          </h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            创建教师 / 学生 / 管理员账号；修改角色、停用或重置密码时会立即吊销目标账号的在线会话
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => {
            setNewUserFieldErrors({});
            setNewUserFormError(undefined);
            setNewUserOpen(true);
          }}
        >
          <UserPlus className="h-4 w-4" />
          新建账号
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-6">
        <div className="mx-auto w-full max-w-6xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl<RoleFilter>
              aria-label="按角色筛选账号"
              size="sm"
              value={roleFilter}
              onValueChange={setRoleFilter}
              options={[
                { value: 'all', label: `全部 (${roleCounts.all})` },
                { value: 'admin', label: `管理员 (${roleCounts.admin})` },
                { value: 'teacher', label: `教师 (${roleCounts.teacher})` },
                { value: 'student', label: `学生 (${roleCounts.student})` },
              ]}
            />

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                aria-label="搜索用户名"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索用户名…"
                className="h-9 pl-9 pr-8 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空用户名搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <Card className="overflow-hidden">
            {usersQuery.isLoading ? (
              <div className="flex items-center justify-center py-14 text-xs text-[var(--ink-muted)]">
                <Spinner className="mr-2" />
                正在加载账号列表…
              </div>
            ) : usersQuery.isError ? (
              <div className="space-y-2 p-8 text-center text-xs text-[var(--verdict-wrong)]">
                <p>加载账号列表失败：{(usersQuery.error as Error).message}</p>
                <Button size="sm" variant="secondary" onClick={() => void usersQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : filteredUsers.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<Users className="h-6 w-6 text-[var(--ink-muted)]" />}
                  title="没有符合条件的账号"
                  description="可切换角色筛选或清空用户名搜索关键词。"
                  action={
                    roleFilter !== 'all' || searchQuery ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setRoleFilter('all');
                          setSearchQuery('');
                        }}
                      >
                        查看全部账号
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                    <tr>
                      <th className="px-5 py-3 font-medium">用户名</th>
                      <th className="px-5 py-3 font-medium">角色</th>
                      <th className="px-5 py-3 font-medium">状态</th>
                      <th className="px-5 py-3 font-medium">用量概览</th>
                      <th className="px-5 py-3 font-medium">创建时间</th>
                      <th className="px-5 py-3 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-default)]">
                    {filteredUsers.map((u) => {
                      const isSelf = u.id === me?.id;
                      return (
                        <tr key={u.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                          <td className="px-5 py-3 font-medium text-[var(--ink-primary)]">
                            <div className="flex items-center gap-2">
                              <span>{u.username}</span>
                              {isSelf && <Badge tone="brand">当前账号</Badge>}
                            </div>
                          </td>
                          <td className="px-5 py-3">
                            <Select
                              aria-label={`账号 ${u.username} 角色`}
                              disabled={isSelf || patchUserMutation.isPending || pendingUserActionLock.locked}
                              value={u.role}
                              onValueChange={(nextRole) => {
                                const roleVal = nextRole as Role;
                                if (roleVal === u.role) return;
                                const copy = buildRoleChangeConfirmation(u.username, u.role, roleVal);
                                setPendingUserActionError(undefined);
                                setPendingUserAction({
                                  id: u.id,
                                  username: u.username,
                                  title: copy.title,
                                  description: copy.description,
                                  body: { role: roleVal },
                                });
                              }}
                              className="h-7 w-28 text-xs"
                            >
                              <option value="teacher">教师</option>
                              <option value="student">学生</option>
                              <option value="admin">管理员</option>
                            </Select>
                          </td>
                          <td className="px-5 py-3">
                            <Badge tone={u.disabled ? 'wrong' : 'correct'}>
                              {u.disabled ? '已停用' : '正常'}
                            </Badge>
                          </td>
                          <td className="px-5 py-3 font-mono-data text-[11px] text-[var(--ink-secondary)]">
                            {u.stats ? (
                              <div className="space-y-0.5">
                                <p>
                                  {u.stats.batches} 批 · {u.stats.submissions} 卷 · {u.stats.mistakes} 错题
                                </p>
                                <p className="text-[10px] text-[var(--ink-muted)]">
                                  {u.stats.totalTokens.toLocaleString()} tok
                                  {u.stats.estimatedCostUsd > 0
                                    ? ` · ${formatUsd(u.stats.estimatedCostUsd)}`
                                    : ''}
                                </p>
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-5 py-3 font-mono-data text-[var(--ink-muted)]">
                            {formatDateTime(u.createdAt)}
                          </td>
                          <td className="px-5 py-3">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setResetPasswordUserId(u.id);
                                  setResetPasswordText('');
                                  setResetPasswordFieldError(undefined);
                                  setResetPasswordFormError(undefined);
                                }}
                              >
                                <KeyRound className="h-3.5 w-3.5" />
                                重置密码
                              </Button>
                              <Button
                                size="sm"
                                variant={u.disabled ? 'secondary' : 'ghost'}
                                className={!u.disabled ? 'text-[var(--verdict-wrong)]' : undefined}
                                disabled={isSelf || patchUserMutation.isPending}
                                onClick={() => {
                                  if (!u.disabled) {
                                    setPendingUserActionError(undefined);
                                    setPendingUserAction({
                                      id: u.id,
                                      username: u.username,
                                      title: `确认停用账号「${u.username}」？`,
                                      description:
                                        '停用后该账号所有在线登录会话将立即失效，且无法继续登录或运行后台任务。',
                                      body: { disabled: true },
                                    });
                                  } else {
                                    patchUserMutation.mutate({
                                      id: u.id,
                                      body: { disabled: false },
                                      source: 'inline',
                                    });
                                  }
                                }}
                              >
                                {u.disabled ? '启用' : '停用'}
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
          </Card>
        </div>
      </div>

      {/* 新建账号弹窗 */}
      <ModalDialog
        open={newUserOpen}
        preventClose={createUserMutation.isPending || newUserLock.locked}
        onOpenChange={(open) => {
          if (!open && (createUserMutation.isPending || newUserLock.locked)) return;
          setNewUserOpen(open);
          if (!open) {
            setNewUserFieldErrors({});
            setNewUserFormError(undefined);
          }
        }}
        title="新建系统账号"
        footer={
          <DialogActionBar error={newUserFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={createUserMutation.isPending || newUserLock.locked}
              onClick={() => {
                setNewUserOpen(false);
                setNewUserFieldErrors({});
                setNewUserFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="admin-create-user-form"
              variant="primary"
              loading={createUserMutation.isPending || newUserLock.locked}
            >
              创建账号
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="admin-create-user-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (newUserLock.lockedRef.current) return;
            const normalizedUsername = newUsername.trim().toLowerCase();
            const errors: { username?: string; password?: string } = {};
            if (!newUser.shape.username.safeParse(normalizedUsername).success) {
              errors.username = '用户名需为 3–64 位小写字母、数字或 _ . -';
            }
            if (!newUser.shape.password.safeParse(newPassword).success) {
              errors.password = '初始密码长度须为 12–256 位';
            }
            setNewUserFieldErrors(errors);
            setNewUserFormError(undefined);
            const firstInvalid = errors.username
              ? 'admin-new-username'
              : errors.password
                ? 'admin-new-password'
                : null;
            if (firstInvalid) {
              window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
              return;
            }
            newUserLock.trigger(() => {
              createUserMutation.mutate({
                username: normalizedUsername,
                password: newPassword,
                role: newRole,
              });
            });
          }}
          className="space-y-3"
        >
          <Field
            id="admin-new-username"
            label="用户名（3–64 位小写字母/数字/._-）"
            required
            error={newUserFieldErrors.username}
          >
            <Input
              value={newUsername}
              onChange={(e) => {
                setNewUsername(e.target.value);
                if (newUserFieldErrors.username) {
                  setNewUserFieldErrors((prev) => ({ ...prev, username: undefined }));
                }
              }}
              autoFocus
            />
          </Field>
          <Field
            id="admin-new-password"
            label="初始密码（12–256 位）"
            required
            error={newUserFieldErrors.password}
          >
            <Input
              type="password"
              value={newPassword}
              onChange={(e) => {
                setNewPassword(e.target.value);
                if (newUserFieldErrors.password) {
                  setNewUserFieldErrors((prev) => ({ ...prev, password: undefined }));
                }
              }}
            />
          </Field>
          <Field label="账号角色">
            <Select
              aria-label="账号角色"
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as Role)}
            >
              <option value="teacher">教师</option>
              <option value="student">学生</option>
              <option value="admin">管理员</option>
            </Select>
          </Field>
        </form>
      </ModalDialog>

      {/* 重置密码弹窗 */}
      <ModalDialog
        open={Boolean(resetPasswordUserId)}
        preventClose={patchUserMutation.isPending || resetPasswordLock.locked}
        onOpenChange={(v) => {
          if (!v && (patchUserMutation.isPending || resetPasswordLock.locked)) return;
          if (!v) {
            setResetPasswordUserId(null);
            setResetPasswordFieldError(undefined);
            setResetPasswordFormError(undefined);
          }
        }}
        title="重置账号密码"
        description="重置后该用户所有现有登录会话将立即失效。"
        footer={
          <DialogActionBar error={resetPasswordFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={patchUserMutation.isPending || resetPasswordLock.locked}
              onClick={() => {
                setResetPasswordUserId(null);
                setResetPasswordFieldError(undefined);
                setResetPasswordFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="admin-reset-password-form"
              variant="primary"
              loading={patchUserMutation.isPending || resetPasswordLock.locked}
            >
              确认重置
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="admin-reset-password-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!resetPasswordUserId || resetPasswordLock.lockedRef.current) return;
            if (!newUser.shape.password.safeParse(resetPasswordText).success) {
              setResetPasswordFieldError('新密码长度必须为 12–256 位');
              setResetPasswordFormError(undefined);
              window.setTimeout(
                () => document.getElementById('admin-reset-password-input')?.focus(),
                0,
              );
              return;
            }
            setResetPasswordFieldError(undefined);
            setResetPasswordFormError(undefined);
            resetPasswordLock.trigger(() => {
              patchUserMutation.mutate({
                id: resetPasswordUserId,
                body: { password: resetPasswordText },
                source: 'resetPassword',
              });
            });
          }}
          className="space-y-3"
        >
          <Field
            id="admin-reset-password-input"
            label="新密码（12–256 位）"
            required
            error={resetPasswordFieldError}
          >
            <Input
              type="password"
              value={resetPasswordText}
              onChange={(e) => {
                setResetPasswordText(e.target.value);
                if (resetPasswordFieldError) setResetPasswordFieldError(undefined);
              }}
              placeholder="请输入新密码（12–256 位）"
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 升管理员 / 停用账号二次确认 */}
      <ConfirmDialog
        open={Boolean(pendingUserAction)}
        onOpenChange={(v) => {
          if (!v && (patchUserMutation.isPending || pendingUserActionLock.locked)) return;
          if (!v) {
            setPendingUserAction(null);
            setPendingUserActionError(undefined);
          }
        }}
        title={pendingUserAction?.title ?? ''}
        description={pendingUserAction?.description}
        confirmLabel="确认变更"
        loading={patchUserMutation.isPending || pendingUserActionLock.locked}
        error={pendingUserActionError}
        onConfirm={() => {
          if (!pendingUserAction) return;
          setPendingUserActionError(undefined);
          pendingUserActionLock.trigger(() => {
            patchUserMutation.mutate({
              id: pendingUserAction.id,
              body: pendingUserAction.body,
              source: 'confirmAction',
            });
          });
        }}
      />
    </div>
  );
}
