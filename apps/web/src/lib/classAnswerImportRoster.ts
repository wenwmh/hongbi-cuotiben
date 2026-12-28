export type RosterMatch<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T; basis: 'exact' | 'cleaned' }
  | { kind: 'confirm'; candidates: T[]; reason: 'ambiguous' | 'fuzzy' }
  | { kind: 'none' };

export function displayStem(value: string): string {
  const dot = value.lastIndexOf('.');
  return (dot > 0 ? value.slice(0, dot) : value).trim();
}

const tokenSeparators = /[\s\u3000·•,，、:：;；_\-().（）[\]【】]+/g;

export function cleanRosterToken(value: string): string {
  let token = displayStem(value).normalize('NFKC').trim().toLowerCase();
  let previous = '';
  while (previous !== token) {
    previous = token;
    token = token
      .replace(/^[\[【(（]?\d{1,6}[\]】)）]?[\s._-]+/, '')
      .replace(/^(?:班级|姓名|学生|学号|作业|答卷|答案|扫描件|拍照|照片|收卷)[\s:_-]*/i, '')
      .replace(/^(?:周[末六日]|星期[一二三四五六日天])(?:作业|答卷)?[\s:_-]*/i, '');
  }
  token = token.replace(/(?:[\s._-]*[（(]\d{1,3}[)）]|[\s._-]+\d{1,3})$/, '');
  return token.replace(tokenSeparators, '').trim();
}

function bareRosterName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function codePoints(value: string): string[] {
  return Array.from(value);
}

function editDistance(left: string, right: string, stopAfter = 2): number {
  const a = codePoints(left);
  const b = codePoints(right);
  if (Math.abs(a.length - b.length) > stopAfter) return stopAfter + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > stopAfter) return stopAfter + 1;
    previous = current;
  }
  return previous[b.length];
}

export function matchRosterStudent<T extends { id: string; username: string; displayName?: string }>(
  sourceName: string,
  students: readonly T[],
): RosterMatch<T> {
  const raw = bareRosterName(sourceName);
  const matching = (predicate: (value: string) => boolean) => students.filter(student =>
    (student.displayName && predicate(student.displayName)) || predicate(student.username));
  const exact = matching(value => bareRosterName(value) === raw);
  if (exact.length === 1) return { kind: 'unique', student: exact[0], basis: 'exact' };
  if (exact.length > 1) return { kind: 'confirm', candidates: exact, reason: 'ambiguous' };

  const cleaned = cleanRosterToken(sourceName);
  if (!cleaned) return { kind: 'none' };
  const cleanedExact = matching(value => cleanRosterToken(value) === cleaned);
  if (cleanedExact.length === 1) {
    return { kind: 'unique', student: cleanedExact[0], basis: 'cleaned' };
  }
  if (cleanedExact.length > 1) {
    return { kind: 'confirm', candidates: cleanedExact, reason: 'ambiguous' };
  }

  // Keep explicit boundaries such as the underscore in 月考1_张三 before cleaning joins the tokens.
  const parts = new Set(bareRosterName(displayStem(sourceName)).split(tokenSeparators));
  const bounded = matching(value => {
    const token = cleanRosterToken(value);
    // Short numbers embedded in titles are often exam or page numbers. Keep exact ID matches above.
    if (!token || /^\d{1,3}$/.test(token)) return false;
    if (parts.has(token)) return true;
    const index = cleaned.indexOf(token);
    if (index < 0) return false;
    const before = cleaned[index - 1];
    const after = cleaned[index + token.length];
    return (!before || !/[a-z0-9]/i.test(before)) && (!after || !/[a-z0-9]/i.test(after));
  });
  if (bounded.length === 1) return { kind: 'unique', student: bounded[0], basis: 'cleaned' };
  if (bounded.length > 1) return { kind: 'confirm', candidates: bounded, reason: 'ambiguous' };

  const fuzzy = matching(value => {
    const token = cleanRosterToken(value);
    return token.length >= 2 && cleaned.length >= 2 && editDistance(cleaned, token, 1) === 1;
  });
  if (fuzzy.length) return { kind: 'confirm', candidates: fuzzy, reason: 'fuzzy' };
  return { kind: 'none' };
}
