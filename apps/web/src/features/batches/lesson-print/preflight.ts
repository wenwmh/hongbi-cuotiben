const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function fits(page: HTMLElement) {
  const area = page.querySelector<HTMLElement>('.lp-content')!;
  const bounds = area.getBoundingClientRect();
  if (area.scrollHeight > area.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1) return false;
  const blocks = page.querySelectorAll<HTMLElement>(
    'header, footer, .lp-heading, .lp-content, .lp-line, .lp-step, .lp-check, .lp-vector, .lp-stem, .lp-result',
  );
  for (const block of blocks) {
    if (block.scrollWidth > block.clientWidth + 1) return false;
    if (block.matches('header, footer, .lp-heading') && block.scrollHeight > block.clientHeight + 1) return false;
  }
  for (const item of page.querySelectorAll('.katex-html > .base, .lp-content > *, figure, aside')) {
    const box = item.getBoundingClientRect();
    if (box.left < bounds.left - 1 || box.right > bounds.right + 1 || box.bottom > bounds.bottom + 1) return false;
  }
  return true;
}

function alignAnnotation(page: HTMLElement) {
  const mark = page.querySelector('.lp-scan polygon')?.getBoundingClientRect();
  const note = page.querySelector<HTMLElement>('aside');
  const title = note?.querySelector('h2');
  if (!note) return;
  note.style.top = '';
  note.style.removeProperty('--leader');
  if (!mark || !title) return;
  const box = note.getBoundingClientRect();
  const paper = note.parentElement!.getBoundingClientRect();
  const anchor = title.getBoundingClientRect();
  const delta = mark.top + mark.height / 2 - anchor.top;
  note.style.top = Math.max(paper.top - box.top, Math.min(delta, paper.bottom - box.bottom)) + 'px';
  const length = anchor.left - mark.right;
  if (length > 0) note.style.setProperty('--leader', length + 'px');
}

export async function preflight(root: HTMLElement) {
  const pages = [...root.querySelectorAll<HTMLElement>('.lp-page')];
  if (pages.length !== 4) throw new Error('讲评页尚未就绪，请重新打开。');
  await Promise.all([...root.querySelectorAll('img')].map(img => img.decode().catch(() => null)));
  // Allow React to replace a failed figure and force font discovery before awaiting ready.
  await nextFrame();
  root.getBoundingClientRect();
  await document.fonts.ready;
  await nextFrame();
  if (!root.isConnected) return;
  for (const [i, page] of pages.entries()) {
    const label = '第 ' + (i + 1) + ' 页「' + page.getAttribute('aria-label') + '」';
    if (page.querySelector('.math-text code, .katex-error')) throw new Error(label + '公式无法排版，请检查公式。');
    delete page.dataset.compact;
    delete page.dataset.short;
    for (const formula of page.querySelectorAll<HTMLElement>('.katex')) {
      formula.classList.remove('lp-wide');
      // Keep short relations intact. For long expressions use KaTeX's own
      // operator boundaries between .base groups, never split a fraction.
      const column = formula.closest<HTMLElement>(
        '.lp-line > .math-text, .lp-result, .lp-step, .lp-check, .lp-stem, .lp-work, aside, .lp-practice, .lp-note',
      );
      if (column && formula.offsetWidth + 6 > column.clientWidth) formula.classList.add('lp-wide');
    }
    if (!fits(page)) page.dataset.compact = '';
    if (i === 3 && !fits(page)) page.dataset.short = '';
    if (i === 0) alignAnnotation(page);
    if (!fits(page)) throw new Error(label + '内容超出版心，请精简文字或公式后再打印。');
  }
  if ([...root.querySelectorAll('img')].some(img => !img.naturalWidth)) {
    throw new Error('图片加载失败，请重新打开。');
  }
}
