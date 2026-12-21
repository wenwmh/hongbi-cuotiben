import { expect, it, vi } from 'vitest';
import {
  composeDiagramSpecPrompt,
  extractPaper,
  synthesizeQuestionDiagram,
  type AskModel,
  type RenderDiagramFn,
} from './index.js';

const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 280" width="360" height="280"><line x1="20" y1="240" x2="340" y2="240" stroke="#0F172A" stroke-width="1.6" /></svg>';
const CLEAN_TIKZ = '\\begin{tikzpicture}\n  \\draw (0,0) -- (3,0);\n\\end{tikzpicture}';

const VALID_GEO_SPEC = {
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

it('always enters Stage 2 with reference crop and full grammar contract instead of short-circuiting on blind Stage-1 spec', async () => {
  const blindStage1Spec = {
    kind: 'geometry',
    points: [
      { id: 'O', op: 'coords', x: 0, y: 0 },
      { id: 'P', op: 'coords', x: 0, y: 0 },
    ],
  };
  const loadReferenceImage = vi.fn(async () => ({ page: 2, data: 'cmVmLWNyb3A=' }));
  const ask = vi.fn<AskModel>(async (req) => {
    expect(req.pages).toEqual([{ page: 2, data: 'cmVmLWNyb3A=' }]);
    expect(req.system).toContain('【数理矢量图声明式规格生成契约】');
    expect(req.system).toContain('尺规作图');
    expect(req.system).toContain('"supported": false');
    return { supported: true, spec: VALID_GEO_SPEC };
  });
  const renderDiagram = vi.fn<RenderDiagramFn>(async () => ({
    svg: CLEAN_SVG,
    tikz: CLEAN_TIKZ,
    width: 360,
    height: 280,
  }));

  const res = await synthesizeQuestionDiagram({
    ask,
    renderDiagram,
    stemLatex: '在等腰三角形 $ABC$ 中，$AB = AC$。',
    figureKind: 'geometry',
    existingSpec: blindStage1Spec,
    loadReferenceImage,
  });

  expect(loadReferenceImage).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  expect(renderDiagram).toHaveBeenCalledWith(VALID_GEO_SPEC, expect.any(AbortSignal));
  expect(res).toMatchObject({
    figureMode: 'svg',
    figureTikz: CLEAN_TIKZ,
    diagramSpec: VALID_GEO_SPEC,
    attempts: 1,
  });
  expect(res?.figureSvg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
  expect(res?.figureSvg).toContain('<line');
});

it('self-heals once in Stage 2 when initial synthesized spec triggers a 422 geometry error', async () => {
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

  let calls = 0;
  const ask = vi.fn<AskModel>(async (req) => {
    calls += 1;
    expect(req.pages).toHaveLength(1);
    if (calls === 1) {
      return { spec: brokenSpec };
    }
    expect(req.system).toContain("undefined point 'D'");
    expect(req.userPrompt).toContain("undefined point 'D'");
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
    referenceImage: { page: 1, data: 'cmVmLWltZw==' },
  });

  expect(ask).toHaveBeenCalledTimes(2);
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

it('cleanly falls back to original image without retries on active rejection {supported: false} or UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE', async () => {
  const renderDiagram = vi.fn<RenderDiagramFn>();
  const askReject = vi.fn<AskModel>(async () => ({
    supported: false,
    reason: '原题含箱线图与扇形图双联组合统计图，超出矢量编译器支持范围',
  }));

  const rejectedRes = await synthesizeQuestionDiagram({
    ask: askReject,
    renderDiagram,
    stemLatex: '如图给出某班成绩的箱线图与扇形统计图，回答下列问题。',
    figureKind: 'chart',
    referenceImage: { page: 2, data: 'Y2hhcnQ=' },
  });
  expect(rejectedRes).toBeNull();
  expect(askReject).toHaveBeenCalledTimes(1);
  expect(renderDiagram).not.toHaveBeenCalled();

  const askUnsupported422 = vi.fn<AskModel>(async () => ({
    spec: { kind: 'chart', chart_type: 'box_plot' },
  }));
  const renderUnsupported = vi.fn<RenderDiagramFn>(async () => {
    throw Object.assign(
      new Error('py-tools /diagram/render HTTP 422: UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE: box_plot unsupported'),
      { status: 422, code: 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE' },
    );
  });
  const fallbackRes = await synthesizeQuestionDiagram({
    ask: askUnsupported422,
    renderDiagram: renderUnsupported,
    stemLatex: '如图为箱线图。',
    figureKind: 'chart',
  });
  expect(fallbackRes).toBeNull();
  expect(askUnsupported422).toHaveBeenCalledTimes(1);
  expect(renderUnsupported).toHaveBeenCalledTimes(1);

  const prompt = composeDiagramSpecPrompt({ figureKind: 'geometry' });
  expect(prompt).toContain('"supported": false');
  expect(prompt).toContain('箱线图');
  expect(prompt).toContain('尺规作图');
  expect(prompt).toContain('严禁提前画出');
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

it('extractPaper compiles geometry specs via Stage 2 with reference crop into clean vector SVG while keeping illustrations as image', async () => {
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
    ask: async (req) => {
      if (req.userPrompt) {
        return { supported: true, spec: VALID_GEO_SPEC };
      }
      return {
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
            diagramSpec: null,
            figure_bbox: [500, 420, 900, 740],
            figure_page: 1,
          },
        ],
      };
    },
  });

  expect(extracted).toHaveLength(2);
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
    { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: null },
    { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: null },
    { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
    { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: null },
  ]);

  // Q21 enters Stage 2 with reference crop + full grammar contract and compiles via renderDiagram
  expect(cropReferenceImage).toHaveBeenCalledTimes(1);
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

it('stops immediately without retrying Stage 2 LLM on 503/500/network renderDiagram errors', async () => {
  const ask = vi.fn<AskModel>(async () => ({ spec: VALID_GEO_SPEC }));
  const loadReferenceImage = vi.fn(async () => ({ page: 1, data: 'Y3JvcA==' }));
  const render503 = vi.fn<RenderDiagramFn>(async () => {
    throw Object.assign(new Error('py-tools /diagram/render HTTP 503: queue full'), { status: 503 });
  });

  const res = await synthesizeQuestionDiagram({
    ask,
    renderDiagram: render503,
    stemLatex: '几何题',
    figureKind: 'geometry',
    loadReferenceImage,
  });

  expect(res).toBeNull();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(render503).toHaveBeenCalledTimes(1);
  expect(loadReferenceImage).toHaveBeenCalledTimes(1);
});

it('extractPaper Stage 2 runs with bounded concurrency (<=3), reports progress per diagram, isolates failures, and resets figureMode on fallback', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const progressNotes: string[] = [];

  const renderDiagram = vi.fn<RenderDiagramFn>(async (spec) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;
    if ((spec as { fail?: boolean }).fail) {
      throw Object.assign(new Error('py-tools /diagram/render HTTP 503'), { status: 503 });
    }
    return { svg: CLEAN_SVG, tikz: CLEAN_TIKZ, width: 360, height: 280 };
  });

  const makeGeoQ = (no: string, fail = false) => ({
    no,
    kind: 'written' as const,
    maxScore: 6,
    stemLatex: `第 ${no} 题几何证明`,
    figureKind: 'geometry' as const,
    figureSvg: fail ? CLEAN_SVG : null,
    figure_bbox: [100, 100, 500, 500] as [number, number, number, number],
    figure_page: 1,
  });

  const extracted = await extractPaper({
    pages: [{ page: 1, data: 'cGFnZTE=' }],
    renderDiagram,
    progress: async (msg) => {
      progressNotes.push(msg);
    },
    ask: async (req) => {
      if (req.userPrompt) {
        const shouldFail = req.userPrompt.includes('第 5 题');
        return {
          spec: {
            kind: 'geometry',
            points: [{ id: 'A', op: 'coords', x: 0, y: 0 }],
            ...(shouldFail ? { fail: true } : {}),
          },
        };
      }
      return {
        questions: [
          makeGeoQ('1'),
          makeGeoQ('2'),
          makeGeoQ('3'),
          makeGeoQ('4'),
          makeGeoQ('5', true),
        ],
      };
    },
  });

  expect(extracted).toHaveLength(5);
  expect(maxInFlight).toBeGreaterThanOrEqual(2);
  expect(maxInFlight).toBeLessThanOrEqual(3);
  expect(progressNotes.filter((m) => m.startsWith('正在绘制矢量配图（'))).toHaveLength(5);
  expect(progressNotes).toContain('正在绘制矢量配图（5/5）');
  expect(extracted[0].figureMode).toBe('svg');
  expect(extracted[4].figureMode).toBe('auto');
});
