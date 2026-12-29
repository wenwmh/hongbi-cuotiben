import { createBrowserRouter, createMemoryRouter, Navigate, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { buildJoinPath, defaultHomeForRole, resolvePostAuthPath } from '@/lib/authRouting';
import { Button, Spinner } from '@/components/ui/primitives';
import { RouteErrorFallback } from '@/components/AppErrorBoundary';
import { AppShell } from './AppShell';
import { LoginPage } from '@/features/auth/LoginPage';
import { ClassInviteJoinPage } from '@/features/auth/ClassInviteJoinPage';
import { BatchesPage } from '@/features/batches/BatchesPage';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { BatchDetailPage } from '@/features/batches/BatchDetailPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { ClassesPage } from '@/features/classes/ClassesPage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { StudentShell } from '@/features/student/StudentShell';
import { StudentAssignmentsPage } from '@/features/student/StudentAssignmentsPage';
import { StudentAssignmentDetailPage } from '@/features/student/StudentAssignmentDetailPage';
import { StudentMistakesPage } from '@/features/student/StudentMistakesPage';
import { FirstPasswordPage } from '@/features/auth/FirstPasswordPage';
import { StudentProfilePage } from '@/features/student/StudentProfilePage';
import { AdminShell } from '@/features/admin/AdminShell';
import { AdminOverviewPage } from '@/features/admin/AdminOverviewPage';
import { AdminEnginesPage } from '@/features/admin/AdminEnginesPage';
import { AdminUsersPage } from '@/features/admin/AdminUsersPage';
import { AdminClassesPage } from '@/features/admin/AdminClassesPage';
import { AdminSystemPage } from '@/features/admin/AdminSystemPage';

function AuthLoadingScreen() {
  return (
    <div className="flex h-dvh items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--ink-secondary)]">
      <Spinner className="mr-2" />
      正在校验登录态…
    </div>
  );
}

function AuthErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6 text-center">
      <p className="text-sm text-[var(--ink-primary)]">暂时无法连接服务器：{message}</p>
      <Button variant="secondary" onClick={onRetry}>
        重试连接
      </Button>
    </div>
  );
}

function useMeGateQuery() {
  return useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
}

function AdminAuthGate() {
  const location = useLocation();
  const meQuery = useMeGateQuery();

  if (meQuery.isLoading) return <AuthLoadingScreen />;
  if (meQuery.isError && (!(meQuery.error instanceof ApiError) || meQuery.error.status !== 401)) {
    return (
      <AuthErrorScreen
        message={(meQuery.error as Error).message}
        onRetry={() => void meQuery.refetch()}
      />
    );
  }

  const user = meQuery.data;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }

  if (user.mustChangePassword) return <FirstPasswordPage user={user} />;
  if (user.role === 'student') {
    return <Navigate to="/student/assignments" replace />;
  }

  if (user.role !== 'admin') {
    return <Navigate to="/batches" replace />;
  }

  return <Outlet />;
}

function TeacherAuthGate() {
  const location = useLocation();
  const meQuery = useMeGateQuery();

  if (meQuery.isLoading) return <AuthLoadingScreen />;
  if (meQuery.isError && (!(meQuery.error instanceof ApiError) || meQuery.error.status !== 401)) {
    return (
      <AuthErrorScreen
        message={(meQuery.error as Error).message}
        onRetry={() => void meQuery.refetch()}
      />
    );
  }

  const user = meQuery.data;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }

  if (user.mustChangePassword) return <FirstPasswordPage user={user} />;
  if (user.role === 'student') {
    return <Navigate to="/student/assignments" replace />;
  }

  return <Outlet />;
}

function StudentAuthGate() {
  const location = useLocation();
  const meQuery = useMeGateQuery();

  if (meQuery.isLoading) return <AuthLoadingScreen />;
  if (meQuery.isError && (!(meQuery.error instanceof ApiError) || meQuery.error.status !== 401)) {
    return (
      <AuthErrorScreen
        message={(meQuery.error as Error).message}
        onRetry={() => void meQuery.refetch()}
      />
    );
  }

  const user = meQuery.data;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }

  if (user.mustChangePassword) return <FirstPasswordPage user={user} />;
  if (user.role !== 'student') {
    return <Navigate to={defaultHomeForRole(user.role)} replace />;
  }

  return <Outlet />;
}

function RoleHomeRedirect() {
  const meQuery = useMeGateQuery();
  if (meQuery.isLoading) return <AuthLoadingScreen />;
  const user = meQuery.data;
  if (!user) return <Navigate to="/login" replace />;
  return <Navigate to={defaultHomeForRole(user.role)} replace />;
}

function PublicLoginGate({ isActivateMode }: { isActivateMode: boolean }) {
  const location = useLocation();
  const meQuery = useMeGateQuery();
  if (meQuery.data && !isActivateMode) {
    const rawNext = new URLSearchParams(location.search).get('next');
    return <Navigate to={resolvePostAuthPath(meQuery.data.role, rawNext)} replace />;
  }
  return <LoginPage />;
}

function PublicLoginRoute() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const isActivateMode = params.get('mode') === 'activate';
  const rawLegacyCode = isActivateMode ? '' : (params.get('code') ?? '').trim();
  if (rawLegacyCode.length > 0) {
    return <Navigate to={buildJoinPath(rawLegacyCode)} replace />;
  }
  return <PublicLoginGate isActivateMode={isActivateMode} />;
}

export const routes = [
  { path: '/vnext/student/mistakes', element: <Navigate to="/student/mistakes" replace /> },
  { path: '/vnext/mistakes', element: <Navigate to="/mistakes" replace /> },
  { path: '/vnext/library', element: <Navigate to="/papers" replace /> },
  { path: '/bank', element: <Navigate to="/papers" replace /> },
  { path: '/vnext/*', element: <Navigate to="/batches" replace /> },
  { path: '/login', element: <PublicLoginRoute />, errorElement: <RouteErrorFallback /> },
  { path: '/join', element: <ClassInviteJoinPage />, errorElement: <RouteErrorFallback /> },
  {
    path: '/admin',
    element: <AdminAuthGate />,
    errorElement: <RouteErrorFallback />,
    children: [
      {
        element: <AdminShell />,
        errorElement: <RouteErrorFallback />,
        children: [
          { index: true, element: <Navigate to="/admin/overview" replace /> },
          { path: 'overview', element: <AdminOverviewPage /> },
          { path: 'engines', element: <AdminEnginesPage /> },
          { path: 'users', element: <AdminUsersPage /> },
          { path: 'classes', element: <AdminClassesPage /> },
          { path: 'system', element: <AdminSystemPage /> },
          { path: '*', element: <Navigate to="/admin/overview" replace /> },
        ],
      },
    ],
  },
  {
    element: <StudentAuthGate />,
    errorElement: <RouteErrorFallback />,
    children: [
      {
        path: '/student',
        element: <StudentShell />,
        errorElement: <RouteErrorFallback />,
        children: [
          { index: true, element: <Navigate to="/student/assignments" replace /> },
          { path: 'assignments', element: <StudentAssignmentsPage /> },
          { path: 'assignments/:assignmentId', element: <StudentAssignmentDetailPage /> },
          { path: 'mistakes', element: <StudentMistakesPage /> },
          { path: 'profile', element: <StudentProfilePage /> },
          { path: '*', element: <Navigate to="/student/assignments" replace /> },
        ],
      },
    ],
  },
  {
    element: <TeacherAuthGate />,
    errorElement: <RouteErrorFallback />,
    children: [
      { path: '/', element: <RoleHomeRedirect /> },
      {
        element: <AppShell />,
        errorElement: <RouteErrorFallback />,
        children: [
          { path: '/batches', element: <BatchesPage /> },
          {
            path: '/batches/:batchId',
            element: <BatchLayout />,
            errorElement: <RouteErrorFallback />,
            children: [
              { index: true, element: <BatchDetailPage /> },
              { path: 'review', element: <SubmissionGradePage /> },
              { path: 'submissions/:submissionId', element: <SubmissionGradePage /> },
            ],
          },
          { path: '/papers', element: <PapersPage /> },
          { path: '/papers/:paperId', element: <PaperEditorPage /> },
          { path: '/mistakes', element: <MistakesPage /> },
          { path: '/classes', element: <ClassesPage /> },
          { path: '/settings', element: <SettingsPage /> },
          { path: '*', element: <RoleHomeRedirect /> },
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
