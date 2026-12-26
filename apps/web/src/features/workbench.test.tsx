import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  listClasses: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      ...mockApi,
    },
  };
});

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
}));

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter([path]);
  return render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
}

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_li',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00Z',
};

describe('工作台端到端交互测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
  });

  it('登录页支持学生登录后进入学生端，且密码错误 401 不触发“登录已失效”', async () => {
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockRejectedValueOnce(new ApiError(401, '用户名或密码错误', true));

    renderAt('/login');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'teacher_li' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong-pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('用户名或密码错误')).toBeInTheDocument();
    expect(screen.queryByText(/登录已失效/)).toBeNull();

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    try {
      const sampleStudent = {
        id: 'stu-login-1',
        username: 'student_01',
        role: 'student' as const,
        disabled: false,
        prefs: { locale: 'zh-CN' },
        createdAt: '2026-04-01T00:00:00Z',
      };
      mockApi.me.mockResolvedValue(sampleStudent);
      mockApi.login.mockResolvedValueOnce(sampleStudent);

      fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'student_01' } });
      fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
      fireEvent.click(screen.getByRole('button', { name: '登录' }));

      expect(await screen.findByRole('heading', { name: '我的作业' })).toBeInTheDocument();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('旧批次深链进入空列表，新建出门考后直接添加第一名学生并上传答卷', async () => {
    const writes: string[] = [];
    let person: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push(url);
        if (url.endsWith('/assessments')) {
          expect(body).toMatchObject({ title: '第一次测评', term_id: 'q4', category: 'exit_ticket', class_id: '' });
          return Response.json({ id: 'first', input_revision: 2 });
        }
        if (url.endsWith('/participants')) person = { participant_id: body.participant_id, label: body.label };
        if (url.endsWith('/submissions')) {
          expect(body.pages).toEqual(['cGFnZQ==']);
          person = { ...person, attempt_id: 'a', state: 'staged' };
        }
        return Response.json({ input_revision: writes.length + 1 });
      }
      if (url.endsWith('/workspace')) return Response.json({
        delivery_mode: 'teacher_upload', collection_state: 'open', report_state: 'dirty',
        cards: [], participants: person ? [person] : [], input_revision: writes.length + 1,
      });
      return Response.json({
        assessments: [], classes: [], terms: [{ id: 'q4', name: '2026-Q4', is_current: true }],
      });
    });
    try {
      const view = renderAt('/batches/old/submissions/one');
      expect(await screen.findByText('还没有作业')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '新建作业 / 阅卷' }));
      fireEvent.change(screen.getByLabelText('标题'), { target: { value: '第一次测评' } });
      fireEvent.change(screen.getByLabelText('类型'), { target: { value: 'exit_ticket' } });
      fireEvent.click(screen.getByText('创建并进入阅卷'));
      fireEvent.change(await screen.findByLabelText('答卷署名'), { target: { value: '学生甲' } });
      expect(view.container.querySelector('[data-slot="teacher-desk-bar"]')).toBeNull();
      fireEvent.click(screen.getByText('添加学生'));
      const file = new File(['page'], 'page.png', { type: 'image/png' });
      const input = await screen.findByLabelText('答卷图片');
      await userEvent.upload(input, file);
      fireEvent.click(screen.getByText('上传答卷'));
      expect(await screen.findByText('结束收卷，开始阅卷')).toBeVisible();
      expect(writes).toEqual([
        '/api/vnext/assessments', '/api/vnext/assessments/first/participants',
        '/api/vnext/assessments/first/submissions',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('命令面板不会叠开在其它模态框上，且可用 Ctrl+K 自行关闭', async () => {
    mockApi.listClasses.mockResolvedValue([]);
    renderAt('/assessments');
    fireEvent.keyDown(await screen.findByRole('button', { name: /账号菜单/ }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '修改密码' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByPlaceholderText(/输入页面或命令/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(await screen.findByPlaceholderText(/输入页面或命令/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(screen.queryByPlaceholderText(/输入页面或命令/)).toBeNull());
  });
});
