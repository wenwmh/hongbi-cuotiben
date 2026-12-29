import type { QuestionPart } from '@hongbi/schema';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CompositeQuestionView,
  normalizeDisplayChoiceOptions,
  parseOptionLinePrefix,
  resolveOptionFigureUrl,
} from './CompositeQuestionView';

afterEach(() => {
  cleanup();
});

describe('CompositeQuestionView per-option figures', () => {
  it('shows part illustrations through scoped URLs and never falls back to math crops', () => {
    const part = {
      id: 'p1', partNo: '(1)', kind: 'written', maxScore: 2, stemLatex: '描述照片',
      figureKind: 'illustration', figureImageKey: 'questions/q/figures/photo.jpg', figureSvg: null,
      optionLayout: 'auto', structuredOptions: [], answerLatex: '', analysisLatex: '', rubric: [],
    } satisfies QuestionPart;
    const { container, rerender } = render(
      <CompositeQuestionView stemLatex="识图" paperId="paper" paperQuestionId="slot" parts={[part]} />,
    );
    expect(container.querySelector('img')).toHaveAttribute('src',
      '/api/papers/paper/questions/slot/figure?partId=p1&v=questions%2Fq%2Ffigures%2Fphoto.jpg');
    const url = '/api/student/assignments/a/snapshot-figures/0?partId=p1';
    rerender(<CompositeQuestionView stemLatex="识图" parts={[{ ...part, figureImageKey: null, figureImageUrl: url }]} />);
    expect(container.querySelector('img')).toHaveAttribute('src', url);
    rerender(<CompositeQuestionView stemLatex="求面积" figureKind="geometry" parts={[{ ...part, figureImageUrl: url }]} />);
    expect(container.querySelector('img')).toBeNull();
    rerender(<CompositeQuestionView stemLatex="识图" parts={[{ ...part, figureImageUrl: 'https://example.com/a.png' }]} />);
    expect(container.querySelector('img')).toBeNull();
  });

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

  it('prefers explicit questionId over storage key prefix for forked variants (Frontend P0-1)', () => {
    expect(
      resolveOptionFigureUrl({
        optionKey: 'A',
        figureImageKey: 'questions/q1/figures/opt-A-orig.jpg',
        questionId: 'q2',
      }),
    ).toBe('/api/questions/q2/options/A/figure?v=questions%2Fq1%2Ffigures%2Fopt-A-orig.jpg');

    const { container } = render(
      <CompositeQuestionView
        questionId="q2"
        stemLatex="变式题：下列图形中是中心对称图形的是（ ）"
        optionLayout="inline-4"
        structuredOptions={[
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-A.jpg' },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-B.jpg' },
        ]}
      />,
    );
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute('src')).toContain('/api/questions/q2/options/A/figure');
    expect(imgs[1].getAttribute('src')).toContain('/api/questions/q2/options/B/figure');
  });

  it('namespaces inline SVG id and url(#...) per option instance to prevent cross-option marker collision (Frontend P1-6)', () => {
    const svgWithMarker =
      '<svg viewBox="0 0 80 60"><defs><marker id="arrow" refX="4" refY="4" markerWidth="6" markerHeight="6"><path d="M0,0 L6,3 L0,6 Z" fill="#111"/></marker></defs><line x1="10" y1="30" x2="70" y2="30" stroke="#111" marker-end="url(#arrow)"/></svg>';
    const { container } = render(
      <CompositeQuestionView
        questionId="q-svg-ns"
        stemLatex="向量箭头选项"
        optionLayout="grid-2"
        structuredOptions={[
          { key: 'A', contentLatex: '', figureSvg: svgWithMarker, figureImageKey: null },
          { key: 'B', contentLatex: '', figureSvg: svgWithMarker, figureImageKey: null },
        ]}
      />,
    );

    const markers = Array.from(container.querySelectorAll('marker'));
    expect(markers).toHaveLength(2);
    const ids = markers.map((m) => m.getAttribute('id'));
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);

    const lines = Array.from(container.querySelectorAll('line'));
    expect(lines).toHaveLength(2);
    expect(lines[0].getAttribute('marker-end')).toBe(`url(#${ids[0]})`);
    expect(lines[1].getAttribute('marker-end')).toBe(`url(#${ids[1]})`);
  });

  it('produces 4 distinct accessible Tab stops without floating compact zoom badge and accessible error state (Frontend P1-5 & P2-2)', () => {
    const { container } = render(
      <CompositeQuestionView
        questionId="q-a11y"
        stemLatex="四图无障碍验证"
        optionLayout="inline-4"
        structuredOptions={[
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-a11y/figures/opt-A.jpg' },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-a11y/figures/opt-B.jpg' },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-a11y/figures/opt-C.jpg' },
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: 'questions/q-a11y/figures/opt-D.jpg' },
        ]}
      />,
    );

    // Exactly 4 focusable image buttons (no duplicate floating zoom buttons in compact mode!)
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(4);
    expect(buttons[0].getAttribute('aria-label')).toContain('A');
    expect(buttons[1].getAttribute('aria-label')).toContain('B');
    expect(buttons[2].getAttribute('aria-label')).toContain('C');
    expect(buttons[3].getAttribute('aria-label')).toContain('D');

    // Trigger load error on option A -> role="group" (not role="img") with focusable retry button
    const firstImg = container.querySelector('img')!;
    fireEvent.error(firstImg);
    const errBox = container.querySelector('[data-slot="question-figure-error"]')!;
    expect(errBox.getAttribute('role')).toBe('group');
    const retryBtn = screen.getByRole('button', { name: '重新加载' });
    expect(retryBtn.className).toContain('max-sm:min-h-[40px]');
  });

  it('parses bare option key lines cleanly without duplicating A. A (Frontend P2-3)', () => {
    expect(parseOptionLinePrefix('A', 0)).toEqual({ key: 'A', contentLatex: '' });
    expect(parseOptionLinePrefix('B.', 1)).toEqual({ key: 'B', contentLatex: '' });
    expect(parseOptionLinePrefix('C. 文心一言', 2)).toEqual({ key: 'C', contentLatex: '文心一言' });
  });
});
