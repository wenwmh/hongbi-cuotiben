import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { ClassMistakeClient, ClassMistakeHubData, StudentTermLedger } from '../api/mistakes';
import { VNextClassMistakeHub } from './VNextClassMistakeHub';

const hubData: ClassMistakeHubData = {
  class_name: '初二(3)班',
  terms: [
    { id: 't-fall', name: '2026 秋季', is_current: true },
    { id: 't-mid', name: '2026 期中', is_current: false },
  ],
  class_mistakes: [
    {
      question_id: 'q-101',
      term_id: 't-fall',
      stem: '已知抛物线顶点在 x 轴上，求参数 m。',
      primary_tag_name: '二次函数',
      sources: ['homework', 'exit_ticket'],
      wrong_student_count: 14,
      wrong_count: 23,
      pending_review_count: 0,
      option_layout: 'auto',
      option_media_mode: 'text_only',
      parts: [],
      options: [],
      figures: [],
    },
  ],
  students: [
    {
      student_id: 'stu-1',
      student_name: '林思远',
      total_mistakes: 5,
      pending_count: 3,
      practicing_count: 1,
      mastered_count: 1,
    },
    {
      student_id: 'stu-2',
      student_name: '周明哲',
      total_mistakes: 2,
      pending_count: 0,
      practicing_count: 1,
      mastered_count: 1,
    },
  ],
};

const studentLedger: StudentTermLedger = {
  student_id: 'stu-1',
  student_name: '林思远',
  term_id: 't-fall',
  mistakes: [
    {
      mistake_id: 'm-1',
      question_id: 'q-101',
      term_id: 't-fall',
      stem: '已知抛物线顶点在 x 轴上，求参数 m。',
      primary_tag_name: '二次函数',
      sources: ['homework', 'exit_ticket'],
      wrong_count: 3,
      mastery_state: 'pending',
      pending_review_count: 0,
      last_wrong_at: '2026-12-20',
      option_layout: 'auto',
      option_media_mode: 'text_only',
      parts: [],
      options: [],
      figures: [],
    },
  ],
};

function mockClient(): ClassMistakeClient {
  return {
    loadHub: vi.fn(async () => hubData),
    loadStudentLedger: vi.fn(async () => studentLedger),
    assembleReviewPaper: vi.fn(async input => ({
      paper_id: 'p-review-1',
      title: '2026 秋季高频讲评卷',
      count: input.question_ids.length,
    })),
    generatePersonalDrill: vi.fn(async input => ({
      assessment_id: 'a-drill-1',
      title: '林思远季度二刷卷',
      count: input.mistake_ids.length,
    })),
  };
}

describe('VNextClassMistakeHub', () => {
  it('区分错误人数与错误次数，支持季度/来源筛选与勾选一键组讲评卷', async () => {
    const client = mockClient();
    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);

    expect(await screen.findByText(/14 人/)).toBeVisible();
    expect(screen.getByText(/23 次/)).toBeVisible();

    // Filter by source
    fireEvent.click(screen.getByRole('button', { name: '出门考' }));
    await waitFor(() => expect(client.loadHub).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'exit_ticket' }),
      expect.any(AbortSignal),
    ));

    // Select question and assemble review paper
    fireEvent.click(screen.getByRole('checkbox', { name: /勾选讲评题/ }));
    fireEvent.click(screen.getByRole('button', { name: '一键组讲评卷 (1)' }));
    await waitFor(() => expect(client.assembleReviewPaper).toHaveBeenCalledWith({
      term_id: 't-fall',
      source: 'exit_ticket',
      question_ids: ['q-101'],
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('已生成讲评卷');
  });

  it('支持按学生穿透查看个人季度错题本并一键生成个人二刷卷', async () => {
    const client = mockClient();
    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);

    await screen.findByText(/14 人/);
    fireEvent.click(screen.getByRole('button', { name: '按学生穿透' }));

    await waitFor(() => expect(client.loadStudentLedger).toHaveBeenCalledWith(
      'stu-1',
      { termId: 't-fall', source: 'all' },
      expect.any(AbortSignal),
    ));
    expect(await screen.findByText('待二刷')).toBeVisible();
    expect(screen.getByText(/3 次/)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '生成个人二刷卷' }));
    await waitFor(() => expect(client.generatePersonalDrill).toHaveBeenCalledWith({
      student_id: 'stu-1',
      term_id: 't-fall',
      source: 'all',
      mistake_ids: ['m-1'],
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('已为 林思远 生成个人二刷卷');
  });

  it('跨生串题竞态：切换学生立即清空旧列表并禁用提交，旧生慢响应绝不回写新生或串题提交', async () => {
    let resolveStu1!: (ledger: StudentTermLedger) => void;
    let resolveStu2!: (ledger: StudentTermLedger) => void;

    const stu2Ledger: StudentTermLedger = {
      student_id: 'stu-2',
      student_name: '周明哲',
      term_id: 't-fall',
      mistakes: [{
        ...studentLedger.mistakes[0],
        mistake_id: 'm-stu2',
        stem: '周明哲专属错题：全等三角形判定。',
      }],
    };

    const client = mockClient();
    client.loadStudentLedger = vi.fn((sid: string) => {
      if (sid === 'stu-1') return new Promise<StudentTermLedger>(r => { resolveStu1 = r; });
      return new Promise<StudentTermLedger>(r => { resolveStu2 = r; });
    });

    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);
    await screen.findByText(/14 人/);

    // Switch to student drilldown -> starts slow stu-1 load
    fireEvent.click(screen.getByRole('button', { name: '按学生穿透' }));
    const drillBtn = screen.getByRole('button', { name: '生成个人二刷卷' });
    expect(drillBtn).toBeDisabled();

    // Immediately switch to stu-2 before stu-1 resolves
    fireEvent.click(screen.getByRole('button', { name: /周明哲/ }));
    expect(drillBtn).toBeDisabled();

    // Resolve stu-2 first
    await act(async () => { resolveStu2(stu2Ledger); });
    expect(await screen.findByText('周明哲专属错题：全等三角形判定。')).toBeVisible();
    expect(drillBtn).not.toBeDisabled();

    // Now resolve stale stu-1 response -> must be ignored
    await act(async () => { resolveStu1(studentLedger); });
    expect(screen.getByText('周明哲专属错题：全等三角形判定。')).toBeVisible();
    expect(screen.queryByText('已知抛物线顶点在 x 轴上，求参数 m。')).toBeNull();

    // Submitting personal drill must strictly submit stu-2's mistake_ids
    fireEvent.click(drillBtn);
    await waitFor(() => expect(client.generatePersonalDrill).toHaveBeenCalledWith({
      student_id: 'stu-2',
      term_id: 't-fall',
      source: 'all',
      mistake_ids: ['m-stu2'],
    }));
  });

  it('R2-P1-02：个人二刷卷与班级讲评卷进行中切学生/切季度不锁死 busy，新上下文可立即组卷', async () => {
    let resolveStu1Drill!: (v: { assessment_id: string; title: string; count: number }) => void;
    let resolveFallAssemble!: (v: { paper_id: string; title: string; count: number }) => void;

    const midHub: ClassMistakeHubData = {
      ...hubData,
      term_id: 't-mid',
      class_mistakes: [{ ...hubData.class_mistakes[0], question_id: 'q-mid', term_id: 't-mid', stem: '期中错题' }],
    };
    const stu2Ledger: StudentTermLedger = {
      student_id: 'stu-2', student_name: '周明哲', term_id: 't-fall',
      mistakes: [{ ...studentLedger.mistakes[0], mistake_id: 'm-stu2', stem: '周明哲题' }],
    };

    const client = mockClient();
    client.loadHub = vi.fn(async ({ termId }) => (termId === 't-mid' ? midHub : hubData));
    client.loadStudentLedger = vi.fn(async sid => (sid === 'stu-2' ? stu2Ledger : studentLedger));
    client.assembleReviewPaper = vi.fn()
      .mockImplementationOnce(() => new Promise(r => { resolveFallAssemble = r; }))
      .mockResolvedValueOnce({ paper_id: 'p-mid', title: '期中讲评卷', count: 1 });
    client.generatePersonalDrill = vi.fn()
      .mockImplementationOnce(() => new Promise(r => { resolveStu1Drill = r; }))
      .mockResolvedValueOnce({ assessment_id: 'a-stu2', title: '周明哲二刷卷', count: 1 });

    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);
    await screen.findByText(/14 人/);

    // 1. Class assemble in-flight -> switch term -> busy resets -> assemble in new term succeeds
    fireEvent.click(screen.getByRole('checkbox', { name: /勾选讲评题/ }));
    fireEvent.click(screen.getByRole('button', { name: '一键组讲评卷 (1)' }));
    fireEvent.change(screen.getByLabelText('选择季度或学期'), { target: { value: 't-mid' } });
    expect(await screen.findByText('期中错题')).toBeVisible();
    fireEvent.click(screen.getByRole('checkbox', { name: /勾选讲评题/ }));
    const midBtn = screen.getByRole('button', { name: '一键组讲评卷 (1)' });
    expect(midBtn).not.toBeDisabled();
    fireEvent.click(midBtn);
    expect(await screen.findByRole('status')).toHaveTextContent('期中讲评卷');
    await act(async () => { resolveFallAssemble({ paper_id: 'p-old', title: '旧秋季卷', count: 1 }); });
    expect(screen.getByRole('status')).toHaveTextContent('期中讲评卷');

    // 2. Personal drill in-flight -> switch student -> busy resets -> stu-2 submits cleanly
    fireEvent.change(screen.getByLabelText('选择季度或学期'), { target: { value: 't-fall' } });
    await screen.findByText(/14 人/);
    fireEvent.click(screen.getByRole('button', { name: '按学生穿透' }));
    await screen.findByText('待二刷');
    fireEvent.click(screen.getByRole('button', { name: '生成个人二刷卷' }));
    fireEvent.click(screen.getByRole('button', { name: /周明哲/ }));
    expect(await screen.findByText('周明哲题')).toBeVisible();
    const stu2Btn = screen.getByRole('button', { name: '生成个人二刷卷' });
    expect(stu2Btn).not.toBeDisabled();
    fireEvent.click(stu2Btn);
    expect(await screen.findByRole('status')).toHaveTextContent('周明哲二刷卷');
    await act(async () => { resolveStu1Drill({ assessment_id: 'a-old', title: '旧林思远卷', count: 1 }); });
    expect(screen.getByRole('status')).toHaveTextContent('周明哲二刷卷');
  });

  it('R2-P1-03：季度切换失败与来源切换失败立即清空旧班级数据，失败后重试可恢复', async () => {
    const midRetryHub: ClassMistakeHubData = {
      ...hubData,
      term_id: 't-mid',
      class_mistakes: [{ ...hubData.class_mistakes[0], term_id: 't-mid' }],
    };
    const client = mockClient();
    client.loadHub = vi.fn()
      .mockResolvedValueOnce(hubData)
      .mockRejectedValueOnce(new Error('term fail'))
      .mockRejectedValueOnce(new Error('source fail'))
      .mockResolvedValueOnce(midRetryHub);

    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);
    await screen.findByText(/14 人/);

    // Term switch fails -> old class mistakes cleared, button disabled
    fireEvent.change(screen.getByLabelText('选择季度或学期'), { target: { value: 't-mid' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法加载班级错题');
    expect(screen.queryByText(/已知抛物线顶点/)).toBeNull();
    expect(screen.getByRole('button', { name: '一键组讲评卷' })).toBeDisabled();

    // Source switch fails -> stays cleared
    fireEvent.click(screen.getByRole('button', { name: '出门考' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法加载班级错题');
    expect(screen.queryByText(/已知抛物线顶点/)).toBeNull();

    // Retry recovers cleanly
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(/已知抛物线顶点/)).toBeVisible();
  });

  it('R2-P1-07：含 pending 待确认数理图的题目禁止勾选与组卷（讲评卷与个人二刷卷均拦截）', async () => {
    const pendingFig = {
      scope: 'stem' as const, panel_index: 1, panel_label: '图1',
      carrier: 'pending' as const, figure_kind: 'geometry' as const,
    };
    const client = mockClient();
    client.loadHub = vi.fn(async () => ({
      ...hubData,
      class_mistakes: [{ ...hubData.class_mistakes[0], figures: [pendingFig] }],
    }));
    client.loadStudentLedger = vi.fn(async () => ({
      ...studentLedger,
      mistakes: [{ ...studentLedger.mistakes[0], figures: [pendingFig] }],
    }));

    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);
    const checkbox = await screen.findByRole('checkbox', { name: /勾选讲评题/ });
    expect(checkbox).toBeDisabled();
    expect(screen.getByText('含待确认数理图，暂不可出卷')).toBeVisible();
    expect(screen.getByRole('button', { name: '一键组讲评卷' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '按学生穿透' }));
    expect(await screen.findByText('含待确认数理图，暂不可出卷')).toBeVisible();
    expect(screen.getByRole('button', { name: '生成个人二刷卷' })).toBeDisabled();
  });

  it('R3-P1-01：HTTP 200 返回错误季度、错误来源或混合季度条目时清空候选且组卷 POST 次数为 0', async () => {
    const wrongTermHub: ClassMistakeHubData = {
      ...hubData,
      term_id: 't-mid', // mismatches current t-fall
      class_mistakes: [{ ...hubData.class_mistakes[0], term_id: 't-mid' }],
    };
    const mixedTermHub: ClassMistakeHubData = {
      ...hubData,
      class_mistakes: [
        hubData.class_mistakes[0],
        { ...hubData.class_mistakes[0], question_id: 'q-mixed', term_id: 't-mid' },
      ],
    };
    const wrongSourceHub: ClassMistakeHubData = {
      ...hubData,
      class_mistakes: [{ ...hubData.class_mistakes[0], sources: ['homework'] }],
    };

    const client = mockClient();
    client.loadHub = vi.fn()
      .mockResolvedValueOnce(wrongTermHub)
      .mockResolvedValueOnce(mixedTermHub)
      .mockResolvedValueOnce(wrongSourceHub);

    render(<MemoryRouter><VNextClassMistakeHub client={client} /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法加载班级错题');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: '一键组讲评卷' })).toBeDisabled();

    // Retry returns mixed terms -> still rejected
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法加载班级错题');
    expect(screen.queryByRole('checkbox')).toBeNull();

    // Switch source to exit_ticket, server returns homework-only item -> rejected
    fireEvent.click(screen.getByRole('button', { name: '出门考' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法加载班级错题');
    expect(client.assembleReviewPaper).not.toHaveBeenCalled();
  });
});
