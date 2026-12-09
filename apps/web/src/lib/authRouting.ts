import type { User } from '@hongbi/schema';
import { safeRedirectTarget } from './api';

export function defaultHomeForRole(role: User['role']): string {
  if (role === 'admin') return '/admin/overview';
  if (role === 'student') return '/student/assignments';
  return '/batches';
}

/**
 * 严格三角色登录后分流：
 * - admin：默认 /admin/overview；放行 /admin/* 及显式深链，拦截 /student/* 与根路径 /
 * - teacher：默认 /batches；自动拦截 /admin/*、/student/* 与根路径 /
 * - student：严格锁在 /student/*，默认 /student/assignments
 */
export function resolvePostAuthPath(role: User['role'], rawNext: string | null | undefined): string {
  const fallback = defaultHomeForRole(role);
  const candidate = safeRedirectTarget(rawNext, fallback);
  const isRoot = /^\/(?:[?#]|$)/.test(candidate);
  const isStudentPath = /^\/student(?:\/|$)/.test(candidate);
  const isAdminPath = /^\/admin(?:\/|$)/.test(candidate);

  if (role === 'student') {
    return isStudentPath ? candidate : '/student/assignments';
  }
  if (role === 'admin') {
    if (isRoot || isStudentPath) return '/admin/overview';
    return candidate;
  }
  // teacher
  if (isRoot || isStudentPath || isAdminPath) return '/batches';
  return candidate;
}
