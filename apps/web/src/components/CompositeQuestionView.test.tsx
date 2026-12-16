import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CompositeQuestionView,
  normalizeDisplayChoiceOptions,
  resolveOptionFigureUrl,
} from './CompositeQuestionView';

afterEach(() => {
  cleanup();
});

describe('CompositeQuestionView per-option figures', () => {
  it('resolves option figure URLs from explicit paper/pool context, stem figureImageUrl, and storage keys', () => {
    expect(
      resolveOptionFigureUrl({
        optionKey: 'A',
        figureImageKey: 'questions/q1/figures/opt-A-1.jpg',
        paperId: 'p-1',
        paperQuestionId: 'pq-1',
      }),
    ).toBe('/api/papers/p-1/questions/pq-1/options/A/figure?v=questions%2Fq1%2Ffigures%2Fopt-A-1.jpg');

    expect(
      resolveOptionFigureUrl({
        optionKey: 'B',
        figureImageKey: 'questions/q1/figures/opt-B-1.jpg',
        questionId: 'q1',
      }),
    ).toBe('/api/questions/q1/options/B/figure?v=questions%2Fq1%2Ffigures%2Fopt-B-1.jpg');

    expect(
      resolveOptionFigureUrl({
        optionKey: 'C',
        figureImageKey: 'questions/q9/figures/opt-C-1.jpg',
        partId: 'part-1',
      }),
    ).toBe('/api/questions/q9/options/C/figure?partId=part-1&v=questions%2Fq9%2Ffigures%2Fopt-C-1.jpg');

    expect(
      resolveOptionFigureUrl({
        optionKey: 'D',
        figureImageKey: 'papers/p2/questions/pq2/figures/opt-D-1.jpg',
      }),
    ).toBe(
      '/api/papers/p2/questions/pq2/options/D/figure?v=papers%2Fp2%2Fquestions%2Fpq2%2Ffigures%2Fopt-D-1.jpg',
    );
  });

  it('renders 4 independent AI-icon options in inline-4 grid without collapsing or leaking stem text', () => {
    const { container } = render(
      <CompositeQuestionView
        paperId="paper-5"
        paperQuestionId="pq-5"
        stemLatex="以下是四款常用的人工智能大模型的图标，其文字上方的图案是中心对称图形的是（ ）"
        optionLayout="inline-4"
        structuredOptions={[
          { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: 'questions/q5/figures/opt-A.jpg' },
          { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: 'questions/q5/figures/opt-B.jpg' },
          { key: 'C', contentLatex: '文心一言', figureSvg: null, figureImageKey: 'questions/q5/figures/opt-C.jpg' },
          { key: 'D', contentLatex: '夸克', figureSvg: null, figureImageKey: 'questions/q5/figures/opt-D.jpg' },
        ]}
      />,
    );

    const list = container.querySelector('[data-slot="choice-options-list"]');
    expect(list?.getAttribute('data-option-layout')).toBe('inline-4');
    expect(list?.getAttribute('data-has-option-figures')).toBe('true');

    const cards = container.querySelectorAll('[data-slot="choice-option-card"]');
    expect(cards).toHaveLength(4);

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(4);
    expect(imgs[0].getAttribute('src')).toContain('/api/papers/paper-5/questions/pq-5/options/A/figure');
    expect(imgs[1].getAttribute('src')).toContain('/api/papers/paper-5/questions/pq-5/options/B/figure');
    expect(imgs[2].getAttribute('src')).toContain('/api/papers/paper-5/questions/pq-5/options/C/figure');
    expect(imgs[3].getAttribute('src')).toContain('/api/papers/paper-5/questions/pq-5/options/D/figure');

    expect(screen.getByText('DeepSeek')).toBeTruthy();
    expect(screen.getByText('ChatGPT')).toBeTruthy();
    expect(screen.getByText('文心一言')).toBeTruthy();
    expect(screen.getByText('夸克')).toBeTruthy();
  });

  it('auto-resolves pool option figures even when caller passes no explicit questionId/paperId', () => {
    const { container } = render(
      <CompositeQuestionView
        stemLatex="下列四个图形中，是轴对称图形的是（ ）"
        optionLayout="auto"
        structuredOptions={[
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-auto/figures/opt-A.jpg' },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-auto/figures/opt-B.jpg' },
        ]}
      />,
    );

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute('src')).toContain('/api/questions/q-auto/options/A/figure');
    expect(imgs[1].getAttribute('src')).toContain('/api/questions/q-auto/options/B/figure');
  });

  it('renders pure vector SVG options and composite part option figures cleanly', () => {
    const svgA = '<svg viewBox="0 0 80 60"><circle cx="40" cy="30" r="20" fill="none" stroke="#111" /></svg>';
    const svgB = '<svg viewBox="0 0 80 60"><rect x="15" y="15" width="50" height="30" fill="none" stroke="#111" /></svg>';
    const { container } = render(
      <CompositeQuestionView
        questionId="q-svg"
        stemLatex="二次函数图像辨析"
        optionLayout="grid-2"
        structuredOptions={[
          { key: 'A', contentLatex: '', figureSvg: svgA, figureImageKey: null },
          { key: 'B', contentLatex: '', figureSvg: svgB, figureImageKey: null },
        ]}
        parts={[
          {
            id: 'p-1',
            partNo: '(1)',
            kind: 'choice',
            maxScore: 3,
            stemLatex: '选出开口向上的图像',
            optionLayout: 'grid-2',
            structuredOptions: [
              { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-svg/figures/p1-opt-A.jpg' },
              { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-svg/figures/p1-opt-B.jpg' },
            ],
            answerLatex: 'A',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
        ]}
      />,
    );

    expect(container.querySelectorAll('svg circle')).toHaveLength(1);
    expect(container.querySelectorAll('svg rect')).toHaveLength(1);
    const partImgs = container.querySelectorAll('[data-part-id="p-1"] img');
    expect(partImgs).toHaveLength(2);
    expect(partImgs[0].getAttribute('src')).toContain(
      '/api/questions/q-svg/options/A/figure?partId=p-1',
    );
  });

  it('does not treat pure-image options as empty shells even when stem also has a figure', () => {
    const res = normalizeDisplayChoiceOptions({
      optionLayout: 'auto',
      hasFigure: true,
      structuredOptions: [
        { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-A.jpg' },
        { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-B.jpg' },
        { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-C.jpg' },
        { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-D.jpg' },
      ],
    });
    expect(res.layout).toBe('inline-4');
    expect(res.options).toHaveLength(4);
  });
});
