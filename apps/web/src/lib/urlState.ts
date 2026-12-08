import type { SetURLSearchParams } from 'react-router-dom';

/**
 * 白名单枚举解析：仅接受 allowed 内的值，其余（含 null / 非法值）安全回退至 fallback。
 */
export function parseEnumParam<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  if (raw !== null && (allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  return fallback;
}

/**
 * 布尔标志位解析：仅 `'1'` 视为 true，其余均安全回退为 false。
 */
export function parseBoolParam(raw: string | null): boolean {
  return raw === '1';
}

/**
 * 搜索词解析：纯空白视为无搜索词，非空保留用户输入内容（不破坏输入过程中的尾部空格）。
 */
export function parseSearchParam(raw: string | null): string {
  if (!raw || !raw.trim()) return '';
  return raw;
}

/**
 * 标识符参数解析（如 topic ID）：去首尾空白，空串或超长/含非法空白返回 null。
 */
export function parseIdParam(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

/**
 * 增量更新 URL SearchParams：
 * - 始终使用 `{ replace: true }`，避免打字或切筛选污染浏览器后退栈；
 * - 仅修改 updates 中声明的键，绝不误删无关参数（如 `?resultId=&page=` 或 `?paperId=`）；
 * - 值为 `null` / `undefined` / `''` 时自动移除对应键，保持链接简洁。
 */
export function patchSearchParams(
  setSearchParams: SetURLSearchParams,
  updates: Record<string, string | null | undefined>,
) {
  setSearchParams(
    (prev) => {
      const next = new URLSearchParams(prev);
      let changed = false;
      for (const [key, value] of Object.entries(updates)) {
        const current = prev.get(key);
        if (value === null || value === undefined || value === '') {
          if (current !== null) {
            next.delete(key);
            changed = true;
          }
        } else if (current !== value) {
          next.set(key, value);
          changed = true;
        }
      }
      return changed ? next : prev;
    },
    { replace: true },
  );
}
