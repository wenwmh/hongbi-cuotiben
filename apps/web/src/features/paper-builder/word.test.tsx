import { Blob as NodeBlob } from 'node:buffer';
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { PaperPreview } from './PaperPreview';
import type { BuilderState } from './usePaperBuilder';
import { downloadWord } from './word';
import { toOmml } from './omml';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// docxArchive writes ZIP_STORED entries with sizes in the local headers.
async function unzip(blob: Blob) {
  const bytes = await blob.arrayBuffer();
  const view = new DataView(bytes);
  const files = new Map<string, ArrayBuffer>();
  let pos = 0;
  while (view.getUint32(pos, true) === 0x04034b50) {
    expect(view.getUint16(pos + 8, true)).toBe(0);
    const size = view.getUint32(pos + 18, true);
    const nameEnd = pos + 30 + view.getUint16(pos + 26, true);
    const name = new TextDecoder().decode(bytes.slice(pos + 30, nameEnd));
    const start = nameEnd + view.getUint16(pos + 28, true);
    pos = start + size;
    files.set(name, bytes.slice(start, pos));
  }
  expect(view.getUint32(pos, true)).toBe(0x02014b50);
  return files;
}

// @regression HB-REG-REAL-E2E-20261229
it('解包 Word，核对题首分值、可编辑公式、选项和小问图文顺序', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const download = vi.spyOn(api, 'triggerBlobDownload').mockImplementation(() => {});
  const sources: string[] = [];
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      naturalWidth = 80;
      naturalHeight = 60;
      async decode() {
        sources.push(this.src);
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const png = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
    (c) => c.charCodeAt(0),
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob([png])));
  const svg = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>';
  const items = [
    {
      score: 6,
      q: {
        id: 'one',
        stemLatex: String.raw`（5分）选择 $\dfrac{x_1^2}{\sqrt{y}}$`,
        figureSvg: svg,
        structuredOptions: ['A', 'B', 'C', 'D'].map((key) => ({
          key,
          contentLatex: String.raw`图${key} $\alpha \le 4$`,
          figureImageKey: key + '.png',
        })),
        parts: [],
      },
    },
    {
      score: 0,
      q: {
        id: 'two',
        stemLatex: '（5 分）解方程组',
        answerLatex: '学生卷隐藏',
        parts: [
          {
            id: 'p1',
            partNo: '(1)',
            maxScore: 0,
            stemLatex: String.raw`（3分）求解 $\begin{cases}x+y=3\\x-y=1\end{cases}$`,
            figureSvg: svg,
          },
          {
            id: 'p2',
            partNo: '(2)',
            maxScore: 0,
            stemLatex: String.raw`验算 $x^2$`,
            figureImageKey: 'questions/two/figures/b.png',
          },
        ],
      },
    },
  ];
  const builder = {
    items,
    sections: [{ kind: '练习', items }],
    payload: [{}, {}],
    visible: new Set(),
    teacher: false,
  } as unknown as BuilderState;
  const { container } = render(<PaperPreview builder={builder} />);
  const sheet = container.querySelector<HTMLElement>('.hb-sheet')!;
  expect(sheet.textContent).not.toMatch(/0\s*分|学生卷隐藏/);
  await downloadWord(sheet, '练习');
  const files = await unzip(download.mock.calls[0][0]);
  const xml = new TextDecoder().decode(files.get('word/document.xml'));
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.querySelector('parsererror')).toBeNull();
  expect(doc.documentElement.textContent?.match(/6\s*分/g)).toHaveLength(2); // section and item
  expect(xml).not.toMatch(/[035]\s*分|学生卷隐藏|\\dfrac|\\alpha/);
  const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
  expect(doc.getElementsByTagNameNS(math, 'oMath')).toHaveLength(7);
  for (const tag of ['f', 'rad', 'sSubSup', 'eqArr', 'd', 'sSup']) {
    expect(doc.getElementsByTagNameNS(math, tag)).toHaveLength(1);
  }
  const illustrated = [...doc.getElementsByTagName('w:p')].filter(
    (p) => p.getElementsByTagName('wp:inline').length,
  );
  expect(illustrated).toHaveLength(7);
  for (const [index, label] of ['选择', 'A.', 'B.', 'C.', 'D.', '(1)', '(2)'].entries()) {
    const p = illustrated[index];
    expect(p.textContent).toContain(label);
    expect(p.getElementsByTagName('a:blip')[0].getAttribute('r:embed')).toBe('img' + (index + 1));
    expect(files.has('word/media/figure' + (index + 1) + '.png')).toBe(true);
  }
  expect(sources.slice(1, 5).map((url) => url.match(/options\/(.)\/figure/)?.[1])).toEqual([
    'A',
    'B',
    'C',
    'D',
  ]);
  expect(sources[6]).toContain('/api/assets/questions/two/figures/b.png');
});

// @regression HB-REG-REAL-E2E-20261229
it('转换带定界符的代数与几何符号，未知宏保留可读文本', () => {
  const xml = toOmml(
    String.raw`\left(\frac{\sqrt[3]{x}}{a_b}\right)\ge\beta\neq\pm\times\div\triangle\angle\perp\parallel\odot`,
  );
  expect(xml).toContain('<m:d>');
  expect(xml).toContain('<m:deg>');
  expect(xml).toContain('<m:sSub>');
  expect(xml?.replace(/<[^>]*>/g, '')).toContain('≥β≠±×÷△∠⊥∥⊙');
  expect(toOmml(String.raw`\unknownMacro{<a&b>}`)).toBeNull();
});

// @regression HB-REG-REAL-E2E-20261229
it('保留向量、上划线、上下限和组合数，拒绝空矩阵', () => {
  const xml = toOmml(String.raw`\displaystyle \vec{x}+\overrightarrow{AB}+\overline{AB}+\lim_{x\to0}\sum_{i=1}^n\binom ni`);
  expect(xml?.match(/<m:acc>/g)).toHaveLength(2);
  expect(xml).toContain('<m:bar>');
  expect(xml?.match(/<m:limLow>/g)).toHaveLength(2);
  expect(xml).toContain('<m:limUpp>');
  expect(xml).toContain('<m:fPr><m:type m:val="noBar"/></m:fPr>');
  expect(toOmml(String.raw`\begin{matrix}\end{matrix}`)).toBeNull();
  const math = document.createElement('math');
  math.innerHTML = '<semantics><mtable><mtr></mtr></mtable></semantics>';
  expect(toOmml('', math)).toBeNull();
});

// @regression HB-REG-REAL-E2E-20261229
it('标题中的未知宏回退到加粗可读文本', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const download = vi.spyOn(api, 'triggerBlobDownload').mockImplementation(() => {});
  const sheet = document.createElement('div');
  sheet.innerHTML = String.raw`<h1><math><annotation encoding="application/x-tex">\unknownMacro{\alpha}</annotation></math></h1>`;
  await downloadWord(sheet, '标题');
  const files = await unzip(download.mock.calls[0][0]);
  const xml = new TextDecoder().decode(files.get('word/document.xml'));
  expect(xml).toContain('<w:b/>');
  expect(xml).toContain('α');
  expect(xml).not.toContain('\\');
});
