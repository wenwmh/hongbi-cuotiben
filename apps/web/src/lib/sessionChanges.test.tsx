import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useRoutes } from 'react-router-dom';
import { newUser, passwordPatch, type User } from '@hongbi/schema';
import { AppProviders, createAppQueryClient } from '@/app/providers';
import { routes } from '@/app/router';
import { api, requestJson } from '@/lib/api';
import {
  announceSessionChange,
  SESSION_CHANGE_STORAGE_KEY,
  StaleSessionError,
  watchSessionChanges,
} from '@/lib/sessionChanges';

const basePrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: false,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const teacherA: User = {
  id: 'teacher-a',
  username: 'teacher_a',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const teacherB: User = {
  id: 'teacher-b',
  username: 'teacher_b',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const studentUser: User = {
  id: 'student-1',
  username: 'student_01',
  role: 'student',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
  });
}

function TestAppRoutes() {
  return useRoutes(routes);
}

describe('跨标签页账号会话同步与切换缓存/在途请求隔离', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('挂载与本标签页 announceSessionChange 不自触发 reload，跨标签页 storage / localStorage.clear() / bfcache pageshow 触发同步', () => {
    window.localStorage.setItem(SESSION_CHANGE_STORAGE_KEY, 'existing-marker');
    const onExternal = vi.fn();
    const stop = watchSessionChanges(onExternal);
    try {
      // 1. 初次挂载绝不自触发 reload 循环
      expect(onExternal).not.toHaveBeenCalled();

      // 2. 本标签页登录/登出/改密调用 announceSessionChange 更新基线，不自触发本标签页 reload
      announceSessionChange();
      const ownMarker = window.localStorage.getItem(SESSION_CHANGE_STORAGE_KEY);
      expect(ownMarker).toBeTruthy();
      expect(ownMarker).not.toBe('existing-marker');
      window.dispatchEvent(new Event('pageshow'));
      expect(onExternal).not.toHaveBeenCalled();

      // 3. 另一标签页切换账号写入新标记并派发 storage 事件 -> 触发同步回调且仅触发一次
      window.localStorage.setItem(SESSION_CHANGE_STORAGE_KEY, 'sibling-tab-marker');
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: SESSION_CHANGE_STORAGE_KEY,
          newValue: 'sibling-tab-marker',
          storageArea: window.localStorage,
        }),
      );
      expect(onExternal).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('pageshow'));
      expect(onExternal).toHaveBeenCalledTimes(1);

      // 4. 另一标签页执行 localStorage.clear()（event.key === null）-> 触发同步回调
      window.localStorage.clear();
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: null,
          newValue: null,
          storageArea: window.localStorage,
        }),
      );
      expect(onExternal).toHaveBeenCalledTimes(2);

      // 5. bfcache 恢复（pageshow 时 localStorage 已被其他页面改写但未收到 storage 事件）-> 触发同步回调
      window.localStorage.setItem(SESSION_CHANGE_STORAGE_KEY, 'bfcache-resumed-marker');
      window.dispatchEvent(new Event('pageshow'));
      expect(onExternal).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it('普通 HTTP（无 crypto.randomUUID）与 localStorage 抛错禁用环境下登录/登出/改密仍正常工作不崩溃', async () => {
    const origRandomUUID = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/login')) return jsonResponse(teacherA);
      if (url.endsWith('/me/password')) return jsonResponse({ ok: true });
      if (url.endsWith('/auth/logout')) return new Response(null, { status: 204 });
      return jsonResponse({});
    }) as typeof fetch;

    try {
      // 1. 无 crypto.randomUUID 的 HTTP 环境仍能生成有效通知标记并广播改密
      await expect(api.login({ username: 'teacher_a', password: 'password-123456' })).resolves.toEqual(teacherA);
      const loginMarker = window.localStorage.getItem(SESSION_CHANGE_STORAGE_KEY);
      expect(loginMarker).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      await expect(
        api.updatePassword({ oldPassword: 'password-123456', newPassword: 'new-password-123456' }),
      ).resolves.toEqual({ ok: true });
      const pwdMarker = window.localStorage.getItem(SESSION_CHANGE_STORAGE_KEY);
      expect(pwdMarker).toBeTruthy();
      expect(pwdMarker).not.toBe(loginMarker);

      // 2. 隐私模式/策略禁用 localStorage 抛 SecurityError 时不阻断 Cookie 鉴权
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError: storage disabled');
      });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('SecurityError: storage disabled');
      });
      const stop = watchSessionChanges(() => {});
      await expect(api.logout()).resolves.toBeUndefined();
      stop();
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: origRandomUUID });
    }
  });

  it('账号 A 切换到账号 B：清除 A 缓存、中止 A 在途慢响应防迟到写回当前视图，且登录页维持学生端拦截与 12 位密码下限', async () => {
    let activeServerUser: User | null = teacherA;
    let resolveDelayedA!: () => void;
    const delayedAGate = new Promise<void>((resolve) => {
      resolveDelayedA = resolve;
    });
    let capturedASignal: AbortSignal | null | undefined;

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/me')) {
        return activeServerUser ? jsonResponse(activeServerUser) : jsonResponse({ error: '请登录' }, 401);
      }
      if (url.endsWith('/auth/logout')) {
        activeServerUser = null;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { username: string };
        if (body.username === 'student_01') {
          activeServerUser = studentUser;
          return jsonResponse(studentUser);
        }
        activeServerUser = teacherB;
        return jsonResponse(teacherB);
      }
      if (url.endsWith('/batches/summary')) {
        if (!activeServerUser) {
          return jsonResponse({ error: '请登录' }, 401);
        }
        if (activeServerUser.id === teacherA.id) {
          capturedASignal = init?.signal;
          await delayedAGate;
          return jsonResponse([
            {
              id: 'batch-a-secret',
              ownerId: teacherA.id,
              title: '教师A的私有阅卷批次',
              classId: null,
              paperId: null,
              providerId: null,
              promptTemplateId: null,
              highRes: false,
              solveBeforeGrade: false,
              recheckMode: 'off',
              draftStandard: null,
              referenceText: '',
              referenceFiles: [],
              instructions: '',
              published: false,
              showAnswers: false,
              aiSummary: null,
              createdAt: '2026-04-01T00:00:00.000Z',
              counts: { total: 1, running: 0, done: 1, failed: 0, needsReview: 0 },
            },
          ]);
        }
        return jsonResponse([
          {
            id: 'batch-b-only',
            ownerId: teacherB.id,
            title: '教师B的专属阅卷批次',
            classId: null,
            paperId: null,
            providerId: null,
            promptTemplateId: null,
            highRes: false,
            solveBeforeGrade: false,
            recheckMode: 'off',
            draftStandard: null,
            referenceText: '',
            referenceFiles: [],
            instructions: '',
            published: false,
            showAnswers: false,
            aiSummary: null,
            createdAt: '2026-04-02T00:00:00.000Z',
            counts: { total: 2, running: 0, done: 2, failed: 0, needsReview: 0 },
          },
        ]);
      }
      if (url.endsWith('/topics')) {
        return activeServerUser ? jsonResponse([]) : jsonResponse({ error: '请登录' }, 401);
      }
      if (
        url.endsWith('/classes') ||
        url.endsWith('/papers/summary') ||
        url.endsWith('/providers') ||
        url.endsWith('/student/assignments')
      ) {
        return activeServerUser ? jsonResponse([]) : jsonResponse({ error: '请登录' }, 401);
      }
      if (url.includes('/prompt-templates')) {
        return activeServerUser ? jsonResponse([]) : jsonResponse({ error: '请登录' }, 401);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    try {
      // 1.1 测试账号 A 在途请求尚未返回时直接通过 api.login 切换到 B：A 的慢请求立即被中止且无法写回
      const qc = createAppQueryClient();
      qc.setQueryData(
        ['topics'],
        [{ id: 'topic-a', ownerId: teacherA.id, title: 'A的旧专题', createdAt: teacherA.createdAt }],
      );

      render(
        <MemoryRouter initialEntries={['/batches']}>
          <AppProviders client={qc}>
            <TestAppRoutes />
          </AppProviders>
        </MemoryRouter>,
      );

      // 等待教师 A 进入工作台且 A 的 /batches/summary 慢请求已在途挂起
      const accountMenuBtn = await screen.findByRole('button', {
        name: new RegExp(`账号菜单\\s+${teacherA.username}`),
      });
      await waitFor(() => expect(capturedASignal).toBeDefined());

      // 再单独验证一条直接通过 requestJson 发起的 A 在途慢请求
      const directInFlightA = requestJson('/batches/summary');

      // 退出教师 A：打开账号下拉菜单点击退出登录，立即中止 A 的在途信号并清理旧缓存
      fireEvent.keyDown(accountMenuBtn, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: '退出登录' }));
      await screen.findByLabelText('用户名');

      expect(capturedASignal?.aborted).toBe(true);
      resolveDelayedA();
      await expect(directInFlightA).rejects.toBeInstanceOf(StaleSessionError);
      expect(qc.getQueryData(['topics'])).toBeUndefined();
      expect(qc.getQueryCache().findAll({ queryKey: ['batches'] }).some((q) => q.state.data !== undefined)).toBe(false);

      // 2. 验证学生登录进入学生端，不泄露教师 A 缓存并可干净退出
      fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'student_01' } });
      fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
      fireEvent.click(screen.getByRole('button', { name: '登录' }));
      expect(await screen.findByRole('heading', { name: '我的作业' })).toBeInTheDocument();
      expect(screen.queryByText('教师A的私有阅卷批次')).toBeNull();
      expect(qc.getQueryCache().findAll({ queryKey: ['batches'] }).some((q) => q.state.data !== undefined)).toBe(false);
      fireEvent.click(await screen.findByRole('button', { name: '退出登录' }));
      await screen.findByLabelText('用户名');

      // 3. 登录教师 B：只显示教师 B 的批次，绝不闪现或残留教师 A 的私有批次
      fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'teacher_b' } });
      fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'teacher-b-pass-1234' } });
      fireEvent.click(screen.getByRole('button', { name: '登录' }));

      expect(await screen.findByText('教师B的专属阅卷批次')).toBeInTheDocument();
      expect(screen.queryByText('教师A的私有阅卷批次')).toBeNull();
      expect(qc.getQueryData(['topics'])).toBeUndefined();

      // 4. 模拟服务端会话突然 401 失效：自动清理 B 的业务缓存并回到登录页，不残留 B 的数据
      activeServerUser = null;
      await expect(requestJson('/topics')).rejects.toMatchObject({ status: 401 });
      await screen.findByLabelText('用户名');
      expect(qc.getQueryData(['me'])).toBeNull();
      expect(qc.getQueryCache().findAll({ queryKey: ['batches'] }).some((q) => q.state.data !== undefined)).toBe(false);

      // 5. 验证既有 12 位新密码最低长度约束保持未降级
      expect(newUser.safeParse({ username: 'teacher_c', password: 'short8ch' }).success).toBe(false);
      expect(newUser.safeParse({ username: 'teacher_c', password: 'valid-12char' }).success).toBe(true);
      expect(passwordPatch.safeParse({ oldPassword: 'old', newPassword: 'short8ch' }).success).toBe(false);
      expect(passwordPatch.safeParse({ oldPassword: 'old', newPassword: 'valid-12char' }).success).toBe(true);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });
});
