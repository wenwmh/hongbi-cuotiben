import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { LibraryClient, LibraryQuestion, LibrarySnapshot } from '../api/libraryBank';
import { VNextLibraryWorkspace } from './VNextLibraryWorkspace';

const svg = '<svg viewBox="0 0 60 60"><path d="M4 50 L30 6 L56 50 Z" fill="none" stroke="#16324f"/></svg>';

const baseQuestions: LibraryQuestion[] = [
  {
    id: 'q1',
    version: 1,
    kind: 'choice',
    stem: '如图1与图2，已知三角形 ABC，求角 B 的度数。',
    option_layout: 'grid-2',
    option_media_mode: 'per_option_figures',
    parts: [],
    options: Array.from('ABCD', key => ({ key, text: `选项${key}` })),
    figures: [
      { scope: 'stem', panel_index: 1, panel_label: '图1', carrier: 'svg', figure_kind: 'geometry', svg_content: svg },
      { scope: 'stem', panel_index: 2, panel_label: '图2', carrier: 'svg', figure_kind: 'geometry', svg_content: svg },
      { scope: 'stem', panel_index: 3, panel_label: '备用图', carrier: 'svg', figure_kind: 'geometry', svg_content: svg },
      ...Array.from('ABCD', key => ({
        scope: 'option' as const,
        option_key: key,
        panel_index: 1,
        panel_label: '',
        carrier: 'svg' as const,
        figure_kind: 'geometry' as const,
        svg_content: svg,
      })),
    ],
    tags: [
      { node_id: 'n-tri', name: '全等三角形', is_primary: true },
      { node_id: 'n-angle', name: '角度计算', is_primary: false },
    ],
    figure_cards: [
      {
        card_id: 'fc-1',
        expected_version: 2,
        panel_index: 1,
        subject: '图 1',
        question: '这张矢量几何图准确吗？',
        pages: [],
        options: [
          { key: 'approve_svg', label: '核准矢量图' },
          { key: 'redraw', label: '重新绘制' },
          { key: 'defer', label: '暂挂' },
        ],
        affirmative: 'approve_svg',
        proposed_figures: [
          { scope: 'stem', panel_index: 1, panel_label: '图1', carrier: 'svg', figure_kind: 'geometry', svg_content: svg },
        ],
      },
    ],
    updated_at: '2026-12-26',
  },
  {
    id: 'q2',
    version: 1,
    kind: 'written',
    stem: '二次函数最值问题，待确认配图。',
    option_layout: 'auto',
    option_media_mode: 'text_only',
    parts: [],
    options: [],
    figures: [
      {
        scope: 'stem',
        panel_index: 1,
        panel_label: '图1',
        carrier: 'pending',
        figure_kind: 'function_plot',
        svg_content: svg,
        clean_illustration: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    ],
    tags: [{ node_id: 'n-func', name: '二次函数', is_primary: true }],
    figure_cards: [],
    updated_at: '2026-12-26',
  },
];

const snapshot: LibrarySnapshot = {
  taxonomy: [
    { id: 'n-geo', parent_id: null, name: '平面几何', question_count: 1 },
    { id: 'n-tri', parent_id: 'n-geo', name: '全等三角形', question_count: 1 },
    { id: 'n-angle', parent_id: 'n-geo', name: '角度计算', question_count: 1 },
    { id: 'n-func', parent_id: null, name: '二次函数', question_count: 1 },
  ],
  questions: baseQuestions,
};

function mockClient(): LibraryClient {
  return {
    load: vi.fn(async () => snapshot),
    updateTags: vi.fn(async (_id, input) => ({
      ...baseQuestions[0],
      version: 2,
      tags: [
        ...(input.primary_node_id ? [{ node_id: input.primary_node_id, name: '二次函数', is_primary: true }] : []),
        ...input.secondary_node_ids.map((id: string) => ({ node_id: id, name: '角度计算', is_primary: false })),
      ],
    })),
    decideFigure: vi.fn(async () => ({ ...baseQuestions[0], version: 2, figure_cards: [] })),
    redrawFigure: vi.fn(async () => ({ ...baseQuestions[0], version: 3 })),
    loadEvidence: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
  };
}

describe('VNextLibraryWorkspace', () => {
  it('支持主/副考点筛选、搜索、多面板+选项图切换零丢图，且 pending 不回退原卷裁片', async () => {
    const client = mockClient();
    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);

    expect(await screen.findByText(/如图1与图2/)).toBeVisible();
    // q1 has 3 stem panels + 4 option figures = 7 imgs; q2 has pending math figure => placeholder only
    expect(screen.getAllByRole('img')).toHaveLength(7);
    expect(screen.getByText('矢量配图待确认')).toBeVisible();

    // Switch option layout across inline-4 / grid-2 / list without losing any figure
    const layoutSelect = screen.getByLabelText('选项列数排版');
    for (const mode of ['inline-4', 'grid-2', 'list']) {
      fireEvent.change(layoutSelect, { target: { value: mode } });
      expect(screen.getAllByRole('img')).toHaveLength(7);
    }

    // Filter by secondary tag scope + 角度计算
    fireEvent.click(screen.getByRole('button', { name: '仅副考点' }));
    fireEvent.click(screen.getByRole('button', { name: /角度计算/ }));
    expect(screen.getByText(/如图1与图2/)).toBeVisible();
    expect(screen.queryByText(/二次函数最值问题/)).toBeNull();

    // Search filter
    fireEvent.click(screen.getByRole('button', { name: /全部考点/ }));
    fireEvent.change(screen.getByLabelText('搜索题干或考点'), { target: { value: '二次函数' } });
    expect(screen.getByText(/二次函数最值问题/)).toBeVisible();
    expect(screen.queryByText(/如图1与图2/)).toBeNull();
  });

  it('抽屉支持编辑主/副考点标签、矢量审校卡裁决与一句话增量重绘', async () => {
    const client = mockClient();
    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);

    await screen.findByText(/如图1与图2/);
    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    expect(screen.getByRole('dialog', { name: '题目考点与配图审校' })).toBeVisible();

    // Update primary tag
    fireEvent.change(screen.getByLabelText('主考点'), { target: { value: 'n-func' } });
    fireEvent.click(screen.getByRole('button', { name: '保存考点标签' }));
    await waitFor(() => expect(client.updateTags).toHaveBeenCalledWith('q1', {
      primary_node_id: 'n-func',
      secondary_node_ids: ['n-angle'],
    }));

    // Approve figure via DecisionCardDeck
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    await waitFor(() => expect(client.decideFigure).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ card_id: 'fc-1', option_key: 'approve_svg' }),
    ));

    // One-sentence incremental redraw
    fireEvent.change(screen.getByLabelText('选择修图面板'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('增量修图指令'), { target: { value: '把角 B 标为 60 度' } });
    fireEvent.click(screen.getByRole('button', { name: '发起增量重绘' }));
    await waitFor(() => expect(client.redrawFigure).toHaveBeenCalledWith('q1', 2, '把角 B 标为 60 度'));
  });
});
