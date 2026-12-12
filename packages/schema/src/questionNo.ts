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
