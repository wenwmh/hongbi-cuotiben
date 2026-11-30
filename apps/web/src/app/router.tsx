import { createBrowserRouter, createMemoryRouter, Navigate, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, safeRedirectTarget } from '@/lib/api';
import { Button, Spinner } from '@/components/ui/primitives';
import { AppShell } from './AppShell';
import { LoginPage } from '@/features/auth/LoginPage';
import { BatchesPage } from '@/features/batches/BatchesPage';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { BatchDetailPage } from '@/features/batches/BatchDetailPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { ClassesPage } from '@/features/classes/ClassesPage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { SettingsPage } from '@/features/settings/SettingsPage';

import { StudentAssignmentsPage } from '@/features/classes/StudentAssignmentsPage';

function AuthGate({ requireAdmin = false, studentPage = false }: { requireAdmin?: boolean; studentPage?: boolean }) {
  const location = useLocation();
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });

  if (meQuery.isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--ink-secondary)]">
        <Spinner className="mr-2" />
        正在校验登录态…
      </div>
    );
  }

  if (meQuery.isError && (!(meQuery.error instanceof ApiError) || meQuery.error.status !== 401)) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6 text-center">
        <p className="text-sm text-[var(--ink-primary)]">
          暂时无法连接服务端：{(meQuery.error as Error).message}
        </p>
        <Button variant="secondary" onClick={() => void meQuery.refetch()}>
          重试连接
        </Button>
      </div>
    );
  }

  const user = meQuery.data;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }

  if (user.role === 'student' && !studentPage) return <Navigate to="/assignments" replace />;
  if (user.role !== 'student' && studentPage) return <Navigate to="/classes" replace />;

  if (requireAdmin && user.role !== 'admin') {
    return <Navigate to="/batches" replace />;
  }

  return <Outlet />;
}

function PublicLoginRoute() {
  const location = useLocation();
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  if (meQuery.data?.role === 'student') return <Navigate to="/assignments" replace />;
  if (meQuery.data) {
    const next = safeRedirectTarget(new URLSearchParams(location.search).get('next'), '/batches');
    return <Navigate to={next} replace />;
  }
  return <LoginPage />;
}

export const routes = [
  { path: '/login', element: <PublicLoginRoute /> },
  { element: <AuthGate studentPage />, children: [{ path: '/assignments', element: <StudentAssignmentsPage /> }] },
  {
    element: <AuthGate />,
    children: [
      {
        element: <AppShell />,
        children: [
          { path: '/', element: <Navigate to="/batches" replace /> },
          { path: '/batches', element: <BatchesPage /> },
          {
            path: '/batches/:batchId',
            element: <BatchLayout />,
            children: [
              { index: true, element: <BatchDetailPage /> },
              { path: 'submissions/:submissionId', element: <SubmissionGradePage /> },
            ],
          },
          { path: '/papers', element: <PapersPage /> },
          { path: '/papers/:paperId', element: <PaperEditorPage /> },
          { path: '/mistakes', element: <MistakesPage /> },
          { path: '/classes', element: <ClassesPage /> },
          { path: '/settings', element: <SettingsPage mode="settings" /> },
          {
            element: <AuthGate requireAdmin />,
            children: [{ path: '/admin/users', element: <SettingsPage mode="admin" /> }],
          },
          { path: '*', element: <Navigate to="/batches" replace /> },
        ],
      },
    ],
  },
];

export function createAppRouter(initialEntries?: string[]) {
  if (initialEntries) {
    return createMemoryRouter(routes, { initialEntries });
  }
  return createBrowserRouter(routes);
}

const browserRouter = typeof window !== 'undefined' ? createBrowserRouter(routes) : null;

export function AppRouter() {
  if (!browserRouter) return null;
  return <RouterProvider router={browserRouter} />;
}
