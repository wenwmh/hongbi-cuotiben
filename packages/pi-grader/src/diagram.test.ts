import { expect, it, vi } from 'vitest';
import {
  extractPaper,
  synthesizeQuestionDiagram,
  type AskModel,
  type RenderDiagramFn,
} from './index.js';

const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 280" width="360" height="280"><line x1="20" y1="240" x2="340" y2="240" stroke="#0F172A" stroke-width="1.6" /></svg>';
const CLEAN_TIKZ = '\\begin{tikzpicture}\n  \\draw (0,0) -- (3,0);\n\\end{tikzpicture}';

it('compiles a valid stage-1 existingSpec directly without extra model calls', async () => {
  const ask = vi.fn<AskModel>();
  const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
    svg: CLEAN_SVG,
    tikz: CLEAN_TIKZ,
    width: 360,
    height: 280,
  }));

  const existingSpec = {
    kind: 'geometry',
    points: [
      { id: 'A', op: 'coords', x: 0, y: 4 },
      { id: 'B', op: 'coords', x: -3, y: 0 },
      { id: 'C', op: 'coords', x: 3, y: 0 },
    ],
    segments: [
      { a: 'A', b: 'B' },
      { a: 'A', b: 'C' },
      { a: 'B', b: 'C' },
    ],
  };

  const res = await synthesizeQuestionDiagram({
    ask,
    renderDiagram,
    stemLatex: '在等腰三角形 $ABC$ 中，$AB = AC$。',
    figureKind: 'geometry',
    existingSpec,
  });

  expect(ask).not.toHaveBeenCalled();
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  expect(renderDiagram).toHaveBeenCalledWith(existingSpec, expect.any(AbortSignal));
  expect(res).toMatchObject({
    figureMode: 'svg',
    figureTikz: CLEAN_TIKZ,
    diagramSpec: existingSpec,
    attempts: 1,
  });
  expect(res?.figureSvg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
  expect(res?.figureSvg).toContain('<line');
});

it('self-heals once when stage-1 existingSpec triggers a 422 geometry error', async () => {
  const brokenSpec = {
    kind: 'geometry',
    points: [
      { id: 'A', op: 'coords', x: 0, y: 4 },
      { id: 'E', op: 'on_ray_equal', origin: 'A', through: 'B', len_from: 'A', len_to: 'D' },
    ],
  };
  const fixedSpec = {
    kind: 'geometry',
    points: [
      { id: 'A', op: 'coords', x: 0, y: 4 },
      { id: 'B', op: 'coords', x: -3, y: 0 },
      { id: 'C', op: 'coords', x: 3, y: 0 },
      { id: 'D', op: 'midpoint', a: 'B', b: 'C' },
      { id: 'E', op: 'on_ray_equal', origin: 'A', through: 'B', len_from: 'A', len_to: 'D' },
    ],
    segments: [
      { a: 'A', b: 'B' },
      { a: 'A', b: 'C' },
      { a: 'B', b: 'C' },
    ],
  };

  const ask = vi.fn<AskModel>(async (req) => {
    expect(req.system).toContain("undefined point 'D'");
    expect(req.userPrompt).toContain("undefined point 'D'");
    expect(req.pages).toHaveLength(1);
    return { spec: fixedSpec };
  });

  const renderDiagram = vi.fn<RenderDiagramFn>(async (spec) => {
    const pts = (spec.points as Array<{ id: string }>) ?? [];
    if (!pts.some((p) => p.id === 'D')) {
      throw Object.assign(
        new Error("py-tools /diagram/render HTTP 422: GeometryError: point 'E' references undefined point 'D'"),
        { status: 422 },
      );
    }
    return { svg: CLEAN_SVG, tikz: CLEAN_TIKZ };
  });

  const res = await synthesizeQuestionDiagram({
    ask,
    renderDiagram,
    stemLatex: '如图，等腰 $\\triangle ABC$ 中 $AD$ 平分 $\\angle BAC$，在 $AB$ 上取 $AE = AD$。',
    figureKind: 'geometry',
    existingSpec: brokenSpec,
    referenceImage: { page: 1, data: 'cmVmLWltZw==' },
  });

  expect(ask).toHaveBeenCalledTimes(1);
  expect(renderDiagram).toHaveBeenCalledTimes(2);
  expect(res).toMatchObject({
    figureMode: 'svg',
    diagramSpec: fixedSpec,
    attempts: 2,
  });
});

it('synthesizes from scratch without existingSpec and retries once on 422, degrading gracefully after max retries', async () => {
  let askCalls = 0;
  const ask = vi.fn<AskModel>(async () => {
    askCalls += 1;
    if (askCalls === 1) {
      return { spec: { kind: 'function_plot', x_range: [5, -5], y_range: [-5, 5], curves: [] } };
    }
    return {
      spec: {
        kind: 'function_plot',
        x_range: [-5, 5],
        y_range: [-5, 5],
        curves: [{ expr: '1/x' }],
      },
    };
  });

  const renderDiagram = vi.fn<RenderDiagramFn>(async (spec) => {
    const xr = spec.x_range as [number, number];
    if (xr[0] >= xr[1]) {
      throw Object.assign(new Error('PlotError: x_range must satisfy min < max'), { status: 422 });
    }
    return { svg: CLEAN_SVG, tikz: CLEAN_TIKZ };
  });

  const recovered = await synthesizeQuestionDiagram({
    ask,
    renderDiagram,
    stemLatex: '画出反比例函数 $y = \\frac{1}{x}$ 的图像。',
    figureKind: 'function_plot',
  });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(renderDiagram).toHaveBeenCalledTimes(2);
  expect(recovered?.figureMode).toBe('svg');
  expect(recovered?.attempts).toBe(2);

  // If every attempt fails 422, gracefully returns null without throwing
  const alwaysFailRender = vi.fn<RenderDiagramFn>(async () => {
    throw Object.assign(new Error('GeometryError: parallel lines'), { status: 422 });
  });
  const alwaysReturnSpec = vi.fn<AskModel>(async () => ({
    spec: { kind: 'geometry', points: [] },
  }));
  const failed = await synthesizeQuestionDiagram({
    ask: alwaysReturnSpec,
    renderDiagram: alwaysFailRender,
    stemLatex: '退化几何题',
    figureKind: 'geometry',
  });
  expect(failed).toBeNull();
  expect(alwaysReturnSpec).toHaveBeenCalledTimes(2);
  expect(alwaysFailRender).toHaveBeenCalledTimes(2);
});

it('skips synthesis for illustration/none figures and propagates AbortSignal', async () => {
  const ask = vi.fn<AskModel>();
  const renderDiagram = vi.fn<RenderDiagramFn>();

  expect(
    await synthesizeQuestionDiagram({
      ask,
      renderDiagram,
      stemLatex: '下列四个二十四节气图案中，是轴对称图形的是（ ）',
      figureKind: 'illustration',
    }),
  ).toBeNull();

  expect(
    await synthesizeQuestionDiagram({
      ask,
      renderDiagram,
      stemLatex: '计算 $1 + 2 = 3$。',
      figureKind: 'none',
    }),
  ).toBeNull();

  expect(ask).not.toHaveBeenCalled();
  expect(renderDiagram).not.toHaveBeenCalled();

  const ac = new AbortController();
  ac.abort(new DOMException('cancelled', 'AbortError'));
  await expect(
    synthesizeQuestionDiagram({
      ask,
      renderDiagram,
      stemLatex: '几何题',
      figureKind: 'geometry',
      existingSpec: { kind: 'geometry', points: [] },
      signal: ac.signal,
    }),
  ).rejects.toThrow();
});

it('extractPaper compiles geometry specs into clean vector SVG (figureMode=svg) while keeping illustrations as image', async () => {
  const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
    svg: CLEAN_SVG,
    tikz: CLEAN_TIKZ,
    width: 360,
    height: 280,
  }));
  const cropReferenceImage = vi.fn(async (page: number) => ({
    page,
    data: 'Y3JvcHBlZA==',
  }));

  const extracted = await extractPaper({
    pages: [{ page: 1, data: 'cGFnZTE=' }],
    renderDiagram,
    cropReferenceImage,
    ask: async () => ({
      questions: [
        {
          no: '2',
          kind: 'choice',
          maxScore: 3,
          stemLatex: '下列二十四节气图标中，是轴对称图形的是（ ）（图中给出 A、B、C、D 四幅圆形图案。）',
          optionsJson: ['A', 'B', 'C', 'D'],
          answerLatex: 'B',
          analysisLatex: 'B 图案沿竖直中轴对称。',
          figureKind: 'illustration',
          figure_bbox: [100, 180, 880, 360],
          figure_page: 1,
        },
        {
          no: '21',
          kind: 'written',
          maxScore: 6,
          stemLatex: '如图，在 $\\triangle ABC$ 中，$AB = AC$，$AD$ 平分 $\\angle BAC$。',
          parts: [
            { partNo: '(1)', kind: 'written', maxScore: 3, stemLatex: '求证：$AD \\perp BC$；' },
            { partNo: '(2)', kind: 'written', maxScore: 3, stemLatex: '求证：$DE = DF$。' },
          ],
          figureKind: 'geometry',
          diagramSpec: {
            kind: 'geometry',
            points: [
              { id: 'A', op: 'coords', x: 0, y: 4 },
              { id: 'B', op: 'coords', x: -3, y: 0 },
              { id: 'C', op: 'coords', x: 3, y: 0 },
            ],
            segments: [
              { a: 'A', b: 'B' },
              { a: 'A', b: 'C' },
              { a: 'B', b: 'C' },
            ],
          },
          figure_bbox: [500, 420, 900, 740],
          figure_page: 1,
        },
      ],
    }),
  });

  expect(extracted).toHaveLength(2);
  // Q2: illustration keeps figureMode='image', strips narration & shell options
  expect(extracted[0]).toMatchObject({
    no: '2',
    stemLatex: '下列二十四节气图标中，是轴对称图形的是（ ）',
    optionsJson: [],
    optionLayout: 'in_stem_figure',
    figureKind: 'illustration',
    figureMode: 'image',
    figureSvg: null,
  });
  expect(extracted[0].structuredOptions).toEqual([
    { key: 'A', contentLatex: '', figureSvg: null },
    { key: 'B', contentLatex: '', figureSvg: null },
    { key: 'C', contentLatex: '', figureSvg: null },
    { key: 'D', contentLatex: '', figureSvg: null },
  ]);

  // Q21: geometry compiles via renderDiagram and wins figureMode='svg' over dirty crop
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  expect(extracted[1]).toMatchObject({
    no: '21',
    maxScore: 6,
    figureKind: 'geometry',
    figureMode: 'svg',
    figureTikz: CLEAN_TIKZ,
  });
  expect(extracted[1].figureSvg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
  expect(extracted[1].parts).toHaveLength(2);
});
