import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import type { HistoryRow } from './assessment';
import { classRedoArchive } from './redoArchive';
import { redoWord } from './redoWord';

const scope = {
  className: '一班', source: '出门考', period: '第四季度', range: ['2026-10-01', '2027-01-01'], topic: '',
};
const question = {
  batchTitle: '练习', assessmentSource: 'exit_ticket', assessmentDate: '2026-12-01',
  questionResultId: 'r1', questionId: 'q', questionNo: '1', questionVersion: 'v1',
  stemLatex: '求 $\\frac{x}{2}$', optionsJson: ['A. 甲', 'B. 乙'],
  parts: [{ partNo: '(1)', stemLatex: '小问', answerLatex: '小问答案', analysisLatex: '小问解析' }],
  answerLatex: '参考答案', studentWrongLatex: '原始错解', analysisLatex: '具体解析', comment: '教师评语',
} as HistoryRow;

function unpack(buffer: ArrayBuffer) {
  const files = new Map<string, ArrayBuffer>();
  const view = new DataView(buffer);
  let pos = 0;
  while (view.getUint32(pos, true) === 0x04034b50) {
    const size = view.getUint32(pos + 18, true);
    const end = pos + 30 + view.getUint16(pos + 26, true);
    const path = new TextDecoder().decode(buffer.slice(pos + 30, end));
    pos = end + view.getUint16(pos + 28, true);
    files.set(path, buffer.slice(pos, pos + size));
    pos += size;
  }
  expect(view.getUint32(pos, true)).toBe(0x02014b50);
  return files;
}

beforeEach(() => vi.stubGlobal('Blob', NodeBlob));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// @invariant HB-INV-AUTHZ
it('Word 只写题干、选项与小问，保留可编辑分式、页眉、留白及内嵌实景图', async () => {
  const sources: string[] = [];
  vi.stubGlobal('Image', class {
    src = '';
    naturalWidth = 80;
    naturalHeight = 60;
    async decode() { sources.push(this.src); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(done => done(new Blob(['png'])));
  const blob = await redoWord('小明 & 小明', scope, [{
    ...question, figureKind: 'illustration', figureImageUrl: '/api/questions/q/figure',
  }]);
  const files = unpack(await blob.arrayBuffer());
  const read = (key: string) => new TextDecoder().decode(files.get(key));
  const xml = read('word/document.xml');
  expect(new DOMParser().parseFromString(xml, 'text/xml').querySelector('parsererror')).toBeNull();
  expect(xml).toContain('<m:f>');
  expect(xml).toContain('小问');
  expect(xml).toContain('乙');
  expect(xml).toContain('w:line="2400"');
  expect(xml).not.toMatch(/答案|解析|原始错解|评语/);
  expect(read('word/header1.xml')).toMatch(/小明 &amp; 小明.*第四季度.*2026-10-01.*出门考/);
  expect(read('word/_rels/document.xml.rels')).toContain('media/figure1.png');
  expect(read('word/media/figure1.png')).toBe('png');
  expect(sources[0]).toMatch(/\/api\/questions\/q\/figure$/);
});

// @invariant HB-INV-VECTOR-ZERO-CROP
it('数理图形缺失时禁止将原卷裁图混入 Word', async () => {
  await expect(redoWord('小明', scope, [{
    ...question, figureKind: 'geometry', figureImageUrl: '/api/questions/q/figure',
  }])).rejects.toThrow(/矢量图/);
});

// @invariant HB-INV-AUTHZ
it('全班依照季度与来源逐人合并同版题次，重名独立，清单包含零题学生', async () => {
  const roster = ['小明', '小明', '=1+2'].map((username, i) => ({ id: String(i), username }));
  vi.spyOn(api, 'listClassStudents').mockResolvedValue(roster as Awaited<ReturnType<typeof api.listClassStudents>>);
  vi.spyOn(api, 'listBatchSummaries').mockResolvedValue([]);
  vi.spyOn(api, 'getClassStudentMistakes').mockImplementation(async (_, id) => ({
    items: [
      ...id === '2' ? [] : [question, { ...question, questionResultId: 'r2', assessmentDate: '2026-10-01' }],
      { ...question, questionResultId: 'r3', assessmentSource: 'homework', questionId: 'h' },
      { ...question, questionResultId: 'r4', assessmentDate: '2027-01-01', questionId: 'old' },
    ],
  } as Awaited<ReturnType<typeof api.getClassStudentMistakes>>));
  const zip = await classRedoArchive('c', scope, new AbortController().signal, vi.fn());
  const files = unpack(await zip.arrayBuffer());
  expect([...files.keys()]).toEqual(['001.docx', '002.docx', 'roster.csv']);
  const doc = unpack(files.get('002.docx')!);
  expect(new TextDecoder().decode(doc.get('word/document.xml'))).toContain('共 1 题');
  const csv = new TextDecoder().decode(files.get('roster.csv'));
  expect(csv).toContain('1,2,001.docx');
  expect(csv).toContain("'=1+2");
});
