import type { User } from '@hongbi/schema';
import { safeRedirectTarget } from './api';

export function defaultHomeForRole(role: User['role']): string {
  if (role === 'admin') return '/admin/overview';
  if (role === 'student') return '/student/assignments';
  return '/assessments';
}

export function sanitizeClassCode(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '').slice(0, 6);
}

export function buildJoinPath(code?: string | null): string {
  const cleaned = sanitizeClassCode(code);
  return cleaned ? `/join?code=${encodeURIComponent(cleaned)}` : '/join';
}

function parseSafeJoinPath(candidate: string): string | null {
  try {
    const parsed = new URL(candidate, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return null;
    if (parsed.pathname !== '/join') return null;
    const rawCode = parsed.searchParams.get('code');
    if (rawCode === null) return '/join';
    return buildJoinPath(rawCode);
  } catch {
    return null;
  }
}

/** 若 next 是合法的站内 /join?code=XXXXXX 路径，则提取 6 位班级码；否则返回空字符串。 */
export function extractJoinCodeFromNext(rawNext: string | null | undefined): string {
  const candidate = safeRedirectTarget(rawNext, '');
  if (!candidate) return '';
  const safeJoin = parseSafeJoinPath(candidate);
  if (!safeJoin) return '';
  try {
    const parsed = new URL(safeJoin, 'http://localhost');
    return sanitizeClassCode(parsed.searchParams.get('code'));
  } catch {
    return '';
  }
}

/**
 * 严格三角色登录后分流：
 * - admin：默认 /admin/overview；放行 /admin/* 及显式深链，拦截 /student/* 与根路径 /
 * - teacher：默认 /assessments；自动拦截 /admin/*、/student/* 与根路径 /
 * - student：严格锁在 /student/* 与安全的 /join（含合法 code query），默认 /student/assignments
 */
export function resolvePostAuthPath(role: User['role'], rawNext: string | null | undefined): string {
  const fallback = defaultHomeForRole(role);
  const candidate = safeRedirectTarget(rawNext, fallback);
  const isRoot = /^\/(?:[?#]|$)/.test(candidate);
  const isStudentPath = /^\/student(?:\/|[?#]|$)/.test(candidate);
  const isAdminPath = /^\/admin(?:\/|[?#]|$)/.test(candidate);
  const safeJoinPath = parseSafeJoinPath(candidate);

  if (role === 'student') {
    if (isStudentPath) return candidate;
    if (safeJoinPath) return safeJoinPath;
    return '/student/assignments';
  }
  if (role === 'admin') {
    if (isRoot || isStudentPath) return '/admin/overview';
    return safeJoinPath ?? candidate;
  }
  // teacher
  if (isRoot || isStudentPath || isAdminPath) return '/assessments';
  return safeJoinPath ?? candidate;
}
