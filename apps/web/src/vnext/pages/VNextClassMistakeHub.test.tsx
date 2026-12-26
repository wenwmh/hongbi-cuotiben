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
});
