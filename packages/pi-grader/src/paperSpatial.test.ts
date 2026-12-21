import { describe, expect, it, vi } from 'vitest';
import {
  auditExtractedQuestionsSpatial,
  composeExtractPrompt,
  extractPaper,
  extractSingleQuestion,
  selectBetterQuestionFigure,
  type AskModel,
  type RenderDiagramFn,
} from './index.js';

const makePages = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ page: i + 1, data: `cGFnZS0ke2krMX0=` }));

describe('Multi-page paper extraction spatial protocol & Issue #83 regressions', () => {
  it('uses highRes windows (<=4 pages/window) and passes pageLabelPrefix="试卷原卷" with system page iron rules in prompt', async () => {
    const seenWindows: number[][] = [];
    const seenPrefixes: Array<string | undefined> = [];
    const seenSystems: string[] = [];

    await extractPaper({
      pages: makePages(6),
      ask: async (req) => {
        seenWindows.push(req.pages.map((p) => p.page));
        seenPrefixes.push(req.pageLabelPrefix);
        seenSystems.push(req.system);
        const firstPage = req.pages[0].page;
        return {
          questions: [
            {
              no: String(firstPage),
              kind: 'written',
              maxScore: 5,
              stemLatex: `第 ${firstPage} 页题干`,
              page: firstPage,
            },
          ],
        };
      },
    });

    // highRes: maxSingle=4, windowSize=4, stride=3 -> [1,2,3,4], [4,5,6]
    expect(seenWindows).toEqual([
      [1, 2, 3, 4],
      [4, 5, 6],
    ]);
    expect(seenPrefixes).toEqual(['试卷原卷', '试卷原卷']);
    expect(seenSystems[0]).toContain('page 与 figure_page 系统页序铁律');
    expect(seenSystems[0]).toContain('严禁默认粘滞填 `1`');
    expect(seenSystems[0]).toContain('禁止本阶段盲猜 diagramSpec');

    const defaultPrompt = composeExtractPrompt();
    expect(defaultPrompt).toContain('figure_page');
    expect(defaultPrompt).toContain('严禁抄录扫描卷面页眉/页脚印刷页码');
  });

  it('accepts camelCase/snake_case figurePage/figureBbox, coerces numeric strings, and strictly rejects invalid/inverted/out-of-window pages in validate (no .catch(0))', async () => {
    let capturedValidate: ((payload: unknown) => unknown) | undefined;

    const rows = await extractPaper({
      pages: makePages(2),
      ask: async (req) => {
        capturedValidate = req.validate;
        return {
          questions: [
            {
              no: '5',
              kind: 'written',
              maxScore: 6,
              stemLatex: '（跨页题）题干在第 1 页，图在第 2 页。',
              page: '1',
              figurePage: '2',
              figureBbox: [100, 120, 480, 400],
              figureKind: 'illustration',
            },
            {
              no: '8',
              kind: 'written',
              maxScore: 8,
              stemLatex: '（同页题）题干和图均在第 2 页。',
              stemPage: 2,
              figure_page: '2',
              figure_bbox: [520, 440, 900, 760],
              figureKind: 'illustration',
              parts: [
                {
                  partNo: '(1)',
                  kind: 'written',
                  maxScore: 4,
                  stemLatex: '小问1',
                  figurePage: '2',
                  figureBbox: [100, 500, 450, 780],
                  figureKind: 'illustration',
                },
                {
                  partNo: '(2)',
                  kind: 'choice',
                  maxScore: 4,
                  stemLatex: '小问2',
                  structuredOptions: [
                    { key: 'A', contentLatex: '', figurePage: '2', figureBbox: [100, 800, 280, 950] },
                    { key: 'B', contentLatex: '', figure_page: 2, figure_bbox: [320, 800, 500, 950] },
                  ],
                },
              ],
            },
          ],
        };
      },
    });

    // Cross-page Q5 (stem P1 + figure P2) preserves exact pages with no false warning
    expect(rows[0]).toMatchObject({
      no: '5',
      stemPage: 1,
      figurePage: 2,
      figureBbox: [100, 120, 480, 400],
      figureVerificationStatus: 'unverified',
    });
    // Same-page Q8 preserves camelCase/snake_case partFigures & optionFigures
    expect(rows[1]).toMatchObject({
      no: '8',
      stemPage: 2,
      figurePage: 2,
      figureBbox: [520, 440, 900, 760],
      figureVerificationStatus: 'unverified',
    });
    expect(rows[1].partFigures).toHaveLength(1);
    expect(rows[1].partFigures?.[0]).toMatchObject({
      partNo: '(1)',
      figurePage: 2,
      figureBbox: [100, 500, 450, 780],
    });
    expect(rows[1].optionFigures).toHaveLength(2);
    expect(rows[1].optionFigures?.every((o) => o.figurePage === 2)).toBe(true);

    // Strict validate must reject malformed/zero/out-of-window/inverted pages so LLM self-corrects
    expect(capturedValidate).toBeTypeOf('function');
    expect(() =>
      capturedValidate!({
        questions: [{ no: '1', stemLatex: '题', figure_page: '第2页', figure_bbox: [100, 100, 400, 400] }],
      }),
    ).toThrow();
    expect(() =>
      capturedValidate!({
        questions: [{ no: '1', stemLatex: '题', figure_page: 0, figure_bbox: [100, 100, 400, 400] }],
      }),
    ).toThrow();
    expect(() =>
      capturedValidate!({
        questions: [{ no: '1', stemLatex: '题', figure_page: 99, figure_bbox: [100, 100, 400, 400] }],
      }),
    ).toThrow(/不在当前窗口允许页码/);
    // Legitimate figure-before-stem layout (figure_page < page within allowedPages) MUST NOT throw hard error;
    // it passes validate and is soft-flagged by auditExtractedQuestionsSpatial.
    expect(() =>
      capturedValidate!({
        questions: [
          { no: '8', stemLatex: '题', page: 2, figure_page: 1, figure_bbox: [100, 100, 400, 400] },
        ],
      }),
    ).not.toThrow();
    // Valid numeric string "2" passes strict validate cleanly
    expect(() =>
      capturedValidate!({
        questions: [
          { no: '5', stemLatex: '题', page: '1', figurePage: '2', figureBbox: [100, 100, 400, 400] },
        ],
      }),
    ).not.toThrow();
  });

  it('flags sticky Page-1 regression & overlapping P1 bboxes with page_mismatch_warning / overlap_warning and avoids poisoning Stage 2 with wrong-page crop', async () => {
    const cropReferenceImage = vi.fn(async (page: number) => ({ page, data: 'Y3JvcA==' }));
    const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
      svg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
      tikz: '\\begin{tikzpicture}\\draw (0,0)--(1,0);\\end{tikzpicture}',
    }));
    const ask = vi.fn<AskModel>(async (req) => {
      if (req.userPrompt) {
        // Stage 2 for Q8 MUST NOT receive a poisoned page-1 crop
        expect(req.pages).toEqual([]);
        return {
          supported: false,
          reason: '原题箱线图与扇形图组合超纲，回退原图',
        };
      }
      return {
        questions: [
          {
            no: '1',
            kind: 'choice',
            maxScore: 3,
            stemLatex: 'P1 第 1 题',
            page: 1,
            figureKind: 'illustration',
            figure_page: 1,
            figure_bbox: [100, 120, 480, 380],
          },
          {
            no: '6',
            kind: 'written',
            maxScore: 4,
            stemLatex: 'P2 第 6 题',
            page: 2,
          },
          {
            no: '7',
            kind: 'written',
            maxScore: 4,
            stemLatex: 'P2 第 7 题',
            page: 2,
          },
          {
            // Issue #83: Q8 is on P2, but sticky model still reported figure_page=1 overlapping Q1!
            no: '8',
            kind: 'written',
            maxScore: 6,
            stemLatex: 'P2 第 8 题统计箱线图与扇形图',
            page: 2,
            figureKind: 'chart',
            figure_page: 1,
            figure_bbox: [110, 130, 470, 370],
          },
        ],
      };
    });

    const rows = await extractPaper({
      pages: makePages(2),
      ask,
      renderDiagram,
      cropReferenceImage,
    });

    const q8 = rows.find((q) => q.no === '8')!;
    expect(q8.figureVerificationStatus).toBe('page_mismatch_warning');
    expect(q8.figureVerificationNote).toContain('第 8 题');
    // Wrong-page crop was NOT fed to Stage 2
    expect(cropReferenceImage).not.toHaveBeenCalled();
    // Unsupported chart rejected cleanly -> no broken SVG/TikZ, renderDiagram not called
    expect(renderDiagram).not.toHaveBeenCalled();
    expect(q8.figureSvg).toBeNull();

    // Also verify pure same-page overlap detection (non-sticky P1)
    const auditedSamePage = auditExtractedQuestionsSpatial(
      [
        { no: '1', stemPage: 1, figurePage: 1, figureBbox: [100, 100, 500, 400] },
        { no: '2', stemPage: 1, figurePage: 1, figureBbox: [120, 110, 490, 390] },
      ],
      1,
    );
    expect(auditedSamePage[0].figureVerificationStatus).toBe('overlap_warning');
    expect(auditedSamePage[1].figureVerificationStatus).toBe('overlap_warning');
  });

  it('selectBetterQuestionFigure prefers page-coherent and non-degenerate figure across overlapping windows', () => {
    const coherentWin = selectBetterQuestionFigure(
      { stemLatex: '题干', stemPage: 2, figurePage: 1, figureBbox: [100, 100, 400, 400] },
      { stemLatex: '完整题干', stemPage: 2, figurePage: 2, figureBbox: [120, 150, 500, 480] },
    );
    expect(coherentWin.figurePage).toBe(2);
    expect(coherentWin.figureBbox).toEqual([120, 150, 500, 480]);

    const nonDegenerateWin = selectBetterQuestionFigure(
      { stemLatex: '题干', stemPage: 2, figurePage: 2, figureBbox: [100, 100, 118, 118] },
      { stemLatex: '题干', stemPage: 2, figurePage: 2, figureBbox: [120, 150, 520, 480] },
    );
    expect(nonDegenerateWin.figureBbox).toEqual([120, 150, 520, 480]);
  });

  it('audits cross-page inversions on optionFigures & partFigures, triggers Stage 2 via option figureKind even with diagramSpec=null, and guards poisoned option crops', async () => {
    const cropReferenceImage = vi.fn(async (page: number) => ({ page, data: 'b3B0LWNyb3A=' }));
    const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><line x1="0" y1="40" x2="120" y2="40"/></svg>',
      tikz: '\\begin{tikzpicture}\\draw (0,0)--(1,0);\\end{tikzpicture}',
    }));
    const stage2Pages: Array<number[]> = [];
    const progressEvents: string[] = [];

    const rows = await extractPaper({
      pages: makePages(2),
      progress: async (msg) => {
        progressEvents.push(msg);
      },
      ask: async (req) => {
        if (req.userPrompt) {
          stage2Pages.push(req.pages.map((p) => p.page));
          return {
            supported: true,
            spec: {
              kind: 'function_plot',
              x_range: [-3, 3],
              y_range: [-3, 3],
              curves: [{ expr: 'x**2' }],
            },
          };
        }
        const payload = {
          questions: [
            {
              no: '6',
              kind: 'choice',
              maxScore: 3,
              stemLatex: '图前题后 + 选项矢量图触发',
              page: 2,
              figureKind: 'none',
              structuredOptions: [
                {
                  key: 'A',
                  contentLatex: '',
                  figureKind: 'function_plot',
                  diagramSpec: null,
                  figure_page: 2,
                  figure_bbox: [100, 200, 300, 380],
                },
                {
                  // Inverted option page (page=2, figure_page=1) -> soft page_mismatch_warning & NO poisoned crop in Stage 2
                  key: 'B',
                  contentLatex: '',
                  figureKind: 'function_plot',
                  diagramSpec: null,
                  figure_page: 1,
                  figure_bbox: [400, 200, 600, 380],
                },
              ],
            },
            {
              no: '7',
              kind: 'written',
              maxScore: 6,
              stemLatex: '第 2 页复合题',
              page: 2,
              parts: [
                {
                  partNo: '(1)',
                  kind: 'written',
                  maxScore: 6,
                  stemLatex: '小问图误标第 1 页',
                  figureKind: 'illustration',
                  figure_page: 1,
                  figure_bbox: [100, 500, 400, 750],
                },
              ],
            },
          ],
        };
        req.validate?.(payload);
        return payload;
      },
      renderDiagram,
      cropReferenceImage,
    });

    const q6 = rows.find((q) => q.no === '6')!;
    const optA = q6.optionFigures?.find((o) => o.optionKey === 'A');
    const optB = q6.optionFigures?.find((o) => o.optionKey === 'B');
    expect(optA?.verificationStatus).toBe('unverified');
    expect(optB?.verificationStatus).toBe('page_mismatch_warning');
    // Both option A and option B synthesized via figureKind='function_plot' even with diagramSpec=null
    expect(q6.structuredOptions.find((o) => o.key === 'A')?.figureSvg).toContain('<svg ');
    expect(q6.structuredOptions.find((o) => o.key === 'B')?.figureSvg).toContain('<svg ');
    // Option A got its page-2 crop, Option B did NOT get poisoned page-1 crop
    expect(cropReferenceImage).toHaveBeenCalledTimes(1);
    expect(stage2Pages).toEqual([[2], []]);
    expect(progressEvents.some((m) => m.includes('选项 A'))).toBe(true);

    const q7 = rows.find((q) => q.no === '7')!;
    expect(q7.partFigures?.[0]?.verificationStatus).toBe('page_mismatch_warning');
  });

  it('enforces Stage 2 wall-clock budget in extractPaper and single-call compact budget in extractSingleQuestion', async () => {
    const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
      tikz: '\\begin{tikzpicture}\\draw (0,0)--(1,0);\\end{tikzpicture}',
    }));
    const askPaper = vi.fn<AskModel>(async (req) => {
      if (req.userPrompt) {
        return { supported: true, spec: { kind: 'geometry', points: [] } };
      }
      return {
        questions: [
          {
            no: '1',
            kind: 'written',
            maxScore: 5,
            stemLatex: '预算耗尽保留原图',
            page: 1,
            figureKind: 'geometry',
            figure_page: 1,
            figure_bbox: [100, 100, 400, 400],
          },
        ],
      };
    });

    const budgeted = await extractPaper({
      pages: makePages(1),
      ask: askPaper,
      renderDiagram,
      stage2BudgetMs: 0,
    });
    expect(budgeted[0].figureSvg).toBeNull();
    expect(budgeted[0].figureBbox).toEqual([100, 100, 400, 400]);
    expect(renderDiagram).not.toHaveBeenCalled();

    // extractSingleQuestion uses maxModelCalls=1 (no second LLM self-heal retry on 422)
    let singleStage2Calls = 0;
    const singleAsk = vi.fn<AskModel>(async (req) => {
      if (req.system.includes('数理矢量图声明式规格生成契约')) {
        singleStage2Calls += 1;
        return { supported: true, spec: { kind: 'geometry', points: [] } };
      }
      return {
        title: '单题识别',
        no: '1',
        kind: 'written',
        maxScore: 5,
        stemLatex: '几何单题',
        figureKind: 'geometry',
        figure_bbox: [100, 100, 400, 400],
      };
    });
    const failingRender = vi.fn<RenderDiagramFn>(async () => {
      throw Object.assign(new Error('py-tools /diagram/render HTTP 422: GeometryError: bad'), { status: 422 });
    });
    const singleRes = await extractSingleQuestion({
      ask: singleAsk,
      page: { page: 1, data: 'cGFnZTE=' },
      renderDiagram: failingRender,
    });
    expect(singleStage2Calls).toBe(1);
    expect(singleRes.figureSvg).toBeNull();
  });
});
