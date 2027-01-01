export const normalizeQuestionNo = (no: string) => {
  let out = '';
  for (const ch of no) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x2460 && cp <= 0x2473) {
      out += `(${cp - 0x2460 + 1})`;
    } else if (cp >= 0x2474 && cp <= 0x2487) {
      out += `(${cp - 0x2474 + 1})`;
    } else if (cp >= 0x2488 && cp <= 0x249b) {
      out += `.${cp - 0x2488 + 1}`;
    } else {
      out += ch;
    }
  }
  return out
    .normalize('NFKC')
    .replace(/\s+/gu, '')
    .replace(/\(\((\d+)\)\)/gu, '($1)');
};

// canonicalQuestionSlotNo mirrors Go internal/qno.CanonicalSlotNo byte-for-byte:
// folds ASCII/fullwidth case, normalizes CJK internal separators ("、", "。", "．") to ".",
// collapses repeated dots, and strips outer "第...题" wrappers and leading/trailing dots.
export const canonicalQuestionSlotNo = (no: string) => {
  const clean = no.replace(/\x00/gu, '');
  let s = normalizeQuestionNo(clean)
    .toLowerCase()
    .replace(/[、。．]/gu, '.')
    .replace(/\.{2,}/gu, '.')
    .replace(/^\.+|\.+$/gu, '');
  if (s.startsWith('第') && s.endsWith('题')) {
    s = s.slice(1, -1).replace(/^\.+|\.+$/gu, '');
  } else {
    if (s.startsWith('第')) s = s.slice(1);
    if (s.endsWith('题')) s = s.slice(0, -1);
    s = s.replace(/^\.+|\.+$/gu, '');
  }
  return s;
};
