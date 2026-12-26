import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { VersionConflict } from '../api/client';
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

    // Search filter (reset tag scope to 主+副考点 first)
    fireEvent.click(screen.getByRole('button', { name: '主+副考点' }));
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
      expected_version: 1,
    }));

    // Approve figure via DecisionCardDeck
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    await waitFor(() => expect(client.decideFigure).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ card_id: 'fc-1', option_key: 'approve_svg' }),
    ));

    // One-sentence incremental redraw targeting 题干 · 图2
    fireEvent.change(screen.getByLabelText('选择修图面板'), { target: { value: 'stem:::2' } });
    fireEvent.change(screen.getByLabelText('增量修图指令'), { target: { value: '把角 B 标为 60 度' } });
    fireEvent.click(screen.getByRole('button', { name: '发起增量重绘' }));
    await waitFor(() => expect(client.redrawFigure).toHaveBeenCalledWith('q1', {
      figure_id: undefined,
      scope: 'stem',
      part_id: null,
      option_key: null,
      panel_index: 2,
      instruction: '把角 B 标为 60 度',
      expected_version: 2,
    }));
  });

  it('R2-P1-05：7 幅图（图1/图2/备用图 + A–D 选项图）生成 7 个独立目标，单选项修图不串归属；无图不虚构图1', async () => {
    const noFigQ: LibraryQuestion = {
      ...baseQuestions[1], id: 'q-no-fig', stem: '纯文字无配图题目', figures: [],
    };
    const client = mockClient();
    client.load = vi.fn(async () => ({ ...snapshot, questions: [baseQuestions[0], noFigQ] }));

    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
    await screen.findByText(/如图1与图2/);

    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    const select = screen.getByLabelText('选择修图面板') as HTMLSelectElement;
    const optionTexts = Array.from(select.options).map(o => o.text);
    expect(optionTexts).toEqual([
      '题干 · 图1', '题干 · 图2', '题干 · 备用图',
      '选项 A · 图1', '选项 B · 图1', '选项 C · 图1', '选项 D · 图1',
    ]);

    fireEvent.change(select, { target: { value: 'option::B:1' } });
    fireEvent.change(screen.getByLabelText('增量修图指令'), { target: { value: '修改选项 B 箭头' } });
    fireEvent.click(screen.getByRole('button', { name: '发起增量重绘' }));
    await waitFor(() => expect(client.redrawFigure).toHaveBeenCalledWith('q1', {
      figure_id: undefined,
      scope: 'option',
      part_id: null,
      option_key: 'B',
      panel_index: 1,
      instruction: '修改选项 B 箭头',
      expected_version: 1,
    }));

    fireEvent.click(screen.getByRole('button', { name: '关闭抽屉' }));
    const editButtons = screen.getAllByRole('button', { name: '编辑标签与配图' });
    fireEvent.click(editButtons[1]);
    expect(screen.getByText('当前题目暂无配图，无需修图。')).toBeVisible();
    expect(screen.queryByLabelText('选择修图面板')).toBeNull();
  });

  it('R2-P1-06：配图审校与标签保存/修图互斥，409 刷新失败仅报失败不误报已更新', async () => {
    let resolveDecide!: (q: LibraryQuestion) => void;
    const client = mockClient();
    client.decideFigure = vi.fn()
      .mockImplementationOnce(() => new Promise<LibraryQuestion>(r => { resolveDecide = r; }))
      .mockRejectedValueOnce(new VersionConflict());
    client.load = vi.fn()
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error('reload network fail'));

    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
    await screen.findByText(/如图1与图2/);

    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    // Start figure review -> locks tags & redraw concurrently
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    expect(screen.getByRole('button', { name: '保存考点标签' })).toBeDisabled();
    expect(screen.getByLabelText('增量修图指令')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '保存考点标签' }));
    expect(client.updateTags).not.toHaveBeenCalled();

    // Resolve with stale version (0 < 1) -> rejected, card must NOT disappear
    await act(async () => { resolveDecide({ ...baseQuestions[0], version: 0 }); });
    expect(screen.getByText('这张矢量几何图准确吗？')).toBeVisible();

    // Next decide triggers 409 -> reload fails -> must show error and NEVER show '这项判断已更新'
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法更新');
    expect(screen.queryByText(/这项判断已更新/)).toBeNull();
  });

  it('R2-P2-01：全部考点下「仅副考点」筛选生效，且支持 3 层及以上考点分类树', async () => {
    const deepSnapshot: LibrarySnapshot = {
      taxonomy: [
        { id: 'l1', parent_id: null, name: '平面几何', question_count: 1 },
        { id: 'l2', parent_id: 'l1', name: '三角形', question_count: 1 },
        { id: 'l3', parent_id: 'l2', name: '全等三角形判定', question_count: 1 },
      ],
      questions: [
        { ...baseQuestions[0], tags: [{ node_id: 'l3', name: '全等三角形判定', is_primary: false }] },
        { ...baseQuestions[1], tags: [{ node_id: 'l1', name: '平面几何', is_primary: true }] },
      ],
    };
    const client = mockClient();
    client.load = vi.fn(async () => deepSnapshot);

    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /全等三角形判定/ })).toBeVisible();

    // Under "全部考点", clicking "仅副考点" keeps only q1 (secondary tag) and hides q2 (only primary tag)
    fireEvent.click(screen.getByRole('button', { name: '仅副考点' }));
    expect(screen.getByText(/如图1与图2/)).toBeVisible();
    expect(screen.queryByText(/二次函数最值问题/)).toBeNull();

    // Selecting level-1 node matches level-3 descendant question
    fireEvent.click(screen.getByRole('button', { name: '主+副考点' }));
    fireEvent.click(screen.getByRole('button', { name: /平面几何/ }));
    expect(screen.getByText(/如图1与图2/)).toBeVisible();
  });

  it('R3-P1-03：409 冲突刷新期间保持题目级锁（含关闭重开），且未变更原卡返回不被误判成功', async () => {
    let resolveReload!: (s: LibrarySnapshot) => void;
    const client = mockClient();
    client.decideFigure = vi.fn()
      // 1st call: returns unchanged card (same card_id + expected_version still in figure_cards)
      .mockResolvedValueOnce({ ...baseQuestions[0], version: 2 })
      // 2nd call: triggers 409 VersionConflict
      .mockRejectedValueOnce(new VersionConflict());
    client.load = vi.fn()
      .mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(() => new Promise<LibrarySnapshot>(r => { resolveReload = r; }));

    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
    await screen.findByText(/如图1与图2/);
    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));

    // 1. Unchanged card returned -> rejected, must NOT advance to "本轮核对完成"
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('尚未确认保存');
    expect(screen.queryByText('本轮核对完成')).toBeNull();
    expect(screen.getByText('这张矢量几何图准确吗？')).toBeVisible();

    // 2. 409 triggers delayed reload -> lock stays held across close + reopen
    fireEvent.click(screen.getByRole('button', { name: /^是/ }));
    await waitFor(() => expect(client.load).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: '保存考点标签' })).toBeDisabled();
    expect(screen.getByLabelText('增量修图指令')).toBeDisabled();

    // Close and immediately reopen same question while 409 reload is still pending -> STILL locked!
    fireEvent.click(screen.getByRole('button', { name: '关闭抽屉' }));
    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    expect(screen.getByRole('button', { name: '保存考点标签' })).toBeDisabled();
    expect(client.updateTags).not.toHaveBeenCalled();

    // Finish delayed reload -> lock releases cleanly
    await act(async () => {
      resolveReload({ ...snapshot, questions: [{ ...baseQuestions[0], version: 3 }, baseQuestions[1]] });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '保存考点标签' })).not.toBeDisabled());
  });

  it('版本覆盖防护：切题后旧修图迟到响应不覆盖，409 冲突自动刷新最新快照', async () => {
    let resolveSlowRedraw!: (q: LibraryQuestion) => void;
    const v3Question: LibraryQuestion = {
      ...baseQuestions[0],
      version: 3,
      stem: '最新版题干（v3）',
    };

    const client = mockClient();
    client.redrawFigure = vi.fn(() => new Promise<LibraryQuestion>(r => { resolveSlowRedraw = r; }));
    client.updateTags = vi.fn().mockRejectedValueOnce(new VersionConflict());
    client.load = vi.fn()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ ...snapshot, questions: [v3Question, baseQuestions[1]] });

    render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
    await screen.findByText(/如图1与图2/);

    // Open q1 drawer and trigger slow redraw
    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    fireEvent.change(screen.getByLabelText('增量修图指令'), { target: { value: '调大顶点标签' } });
    fireEvent.click(screen.getByRole('button', { name: '发起增量重绘' }));

    // Close q1 drawer before redraw resolves
    fireEvent.click(screen.getByRole('button', { name: '关闭抽屉' }));

    // Stale redraw resolves after drawer closed -> must NOT overwrite
    await act(async () => {
      resolveSlowRedraw({ ...baseQuestions[0], version: 2, stem: '旧迟到修图结果' });
    });
    expect(screen.queryByText('旧迟到修图结果')).toBeNull();

    // Reopen q1 drawer and trigger 409 VersionConflict on saveTags -> triggers reload to v3
    fireEvent.click(screen.getByRole('button', { name: '审校待确认配图' }));
    fireEvent.click(screen.getByRole('button', { name: '保存考点标签' }));

    expect(await screen.findByText('最新版题干（v3）')).toBeVisible();
    expect(client.load).toHaveBeenCalledTimes(2);
  });
});

it('暂挂后同一卡片可继续核对，恢复后展示新卡', async () => {
  const client = mockClient();
  const q = baseQuestions[0];
  const card = { ...q.figure_cards[0], affirmative: undefined };
  client.load = vi.fn(async () => ({ ...snapshot, questions: [{ ...q, figure_cards: [card] }] }));
  client.decideFigure = vi.fn()
    .mockResolvedValueOnce({ ...q, figure_cards: [
      { ...card, deferred: true, options: [{ key: 'resume', label: '继续核对' }] },
    ] })
    .mockResolvedValueOnce({ ...q, figure_cards: [{ ...card, card_id: 'fc-2' }] });
  render(<MemoryRouter><VNextLibraryWorkspace client={client} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '审校待确认配图' }));
  fireEvent.click(await screen.findByRole('button', { name: /暂挂/ }));
  fireEvent.click(await screen.findByRole('button', { name: /继续核对/ }));
  expect(await screen.findByRole('button', { name: /核准矢量图/ })).toBeVisible();
  expect(client.decideFigure).toHaveBeenLastCalledWith(q.id, expect.objectContaining({
    option_key: 'resume', card_id: card.card_id, expected_version: card.expected_version,
  }));
});
