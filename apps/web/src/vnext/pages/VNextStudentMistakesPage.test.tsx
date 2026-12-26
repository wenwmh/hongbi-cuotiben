import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { parseStudentMistakeFeed, type StudentMistakeClient, type StudentMistakeFeed } from '../api/mistakes';
import { VNextStudentMistakesPage } from './VNextStudentMistakesPage';

const safeSvg = '<svg viewBox="0 0 40 40"><path d="M2 30 L20 4 L38 30 Z"/></svg>';

function rawFeed(showAnswers: boolean) {
  return {
    student_name: '林思远',
    show_answers: showAnswers,
    terms: [
      { id: 't-fall', name: '2026 秋季', is_current: true },
      { id: 't-final', name: '2026 期末', is_current: false },
    ],
    items: [
      {
        mistake_id: 'sm-1',
        term_id: 't-fall',
        stem: '求等腰三角形顶角的大小。',
        primary_tag_name: '等腰三角形',
        sources: ['homework'],
        wrong_count: 2,
        mastery_state: 'pending',
        last_wrong_at: '2026-12-20',
        option_layout: 'auto',
        option_media_mode: 'text_only',
        parts: [],
        options: [],
        figures: [{ scope: 'stem', panel_index: 1, panel_label: '图1', svg: safeSvg }],
        answer: 'SECRET_ANSWER_40_DEG',
        analysis: 'SECRET_ANALYSIS_TEXT',
        rubric: ['SECRET_RUBRIC_STEP'],
        teacher_comment: 'SECRET_TEACHER_COMMENT',
      },
      {
        mistake_id: 'sm-2',
        term_id: 't-fall',
        stem: '出门考二次函数开口方向判定。',
        primary_tag_name: '二次函数',
        sources: ['exit_ticket'],
        wrong_count: 1,
        mastery_state: 'mastered',
        last_wrong_at: '2026-12-22',
        option_layout: 'auto',
        option_media_mode: 'text_only',
        parts: [],
        options: [],
        figures: [],
        answer: 'a > 0',
        analysis: '开口向上',
        rubric: ['写出判定条件'],
        teacher_comment: '已掌握',
      },
    ],
  };
}

describe('VNextStudentMistakesPage', () => {
  it('show_answers=false 时物理不渲染答案、解析、评分要点与教师评语，且安全渲染题图', async () => {
    const client: StudentMistakeClient = {
      load: vi.fn(async () => parseStudentMistakeFeed(rawFeed(false))),
      updateMastery: vi.fn(async (id, state) => ({ mistake_id: id, mastery_state: state })),
    };

    const { container } = render(<VNextStudentMistakesPage client={client} />);
    expect(await screen.findByText('求等腰三角形顶角的大小。')).toBeVisible();
    expect(within(screen.getByRole('article')).getByText('待二刷')).toBeVisible();
    expect(screen.getByRole('img', { name: '图1' })).toBeVisible();

    // Strict anti-leakage assertion: none of the secret strings exist anywhere in DOM
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(container.innerHTML).not.toContain('SECRET_ANALYSIS_TEXT');
    expect(container.innerHTML).not.toContain('SECRET_RUBRIC_STEP');
    expect(container.innerHTML).not.toContain('SECRET_TEACHER_COMMENT');

    // One-question-per-page navigation
    expect(screen.queryByText('出门考二次函数开口方向判定。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    expect(screen.getByText('出门考二次函数开口方向判定。')).toBeVisible();
    expect(within(screen.getByRole('article')).getByText('已掌握')).toBeVisible();

    // Source and term filter triggers reload
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'exit_ticket' } });
    await waitFor(() => expect(client.load).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'exit_ticket' }),
      expect.any(AbortSignal),
    ));
  });

  it('show_answers=true 时展示答案与评语，并支持更新二刷掌握状态', async () => {
    const client: StudentMistakeClient = {
      load: vi.fn(async () => parseStudentMistakeFeed(rawFeed(true))),
      updateMastery: vi.fn(async (id, state) => ({ mistake_id: id, mastery_state: state })),
    };

    render(<VNextStudentMistakesPage client={client} />);
    expect(await screen.findByText('SECRET_ANSWER_40_DEG')).toBeVisible();
    expect(screen.getByText('SECRET_ANALYSIS_TEXT')).toBeVisible();
    expect(screen.getByText('SECRET_RUBRIC_STEP')).toBeVisible();
    expect(screen.getByText('SECRET_TEACHER_COMMENT')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '标记已掌握' }));
    await waitFor(() => expect(client.updateMastery).toHaveBeenCalledWith('sm-1', 'mastered'));
    expect(await within(screen.getByRole('article')).findByText('已掌握')).toBeVisible();
  });

  it('拒绝学生端混入恶意 SVG 或带数学 figure_kind 的位图', () => {
    const bad = rawFeed(false);
    bad.items[0].figures = [{
      scope: 'stem', panel_index: 1, panel_label: '图1',
      png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      figure_kind: 'geometry',
    } as unknown as { scope: 'stem'; panel_index: number; panel_label: string; svg: string }];
    expect(() => parseStudentMistakeFeed(bad)).toThrow();
  });

  it('防泄题竞态：切季度瞬间清空旧答案，且旧季度慢响应(show_answers=true)绝不覆盖新季度(show_answers=false)', async () => {
    let resolveSlowTerm1!: (value: StudentMistakeFeed) => void;
    let resolveTerm2!: (value: StudentMistakeFeed) => void;

    const term1Visible = parseStudentMistakeFeed(rawFeed(true));
    const term2HiddenRaw = {
      ...rawFeed(false),
      items: [{
        ...rawFeed(false).items[0],
        mistake_id: 'sm-term2',
        term_id: 't-final',
        stem: '期末二刷题：隐藏答案态。',
      }],
    };

    const load = vi.fn()
      // 1st call: initial load shows term 1 with answers visible
      .mockResolvedValueOnce(term1Visible)
      // 2nd call: switch to homework in term 1 (slow, returns show_answers=true)
      .mockImplementationOnce(() => new Promise<StudentMistakeFeed>(r => { resolveSlowTerm1 = r; }))
      // 3rd call: switch to term 2 (returns unstripped raw with show_answers=false)
      .mockImplementationOnce(() => new Promise<StudentMistakeFeed>(r => { resolveTerm2 = r; }));

    const client: StudentMistakeClient = {
      load,
      updateMastery: vi.fn(async (id, state) => ({ mistake_id: id, mastery_state: state })),
    };

    const { container } = render(<VNextStudentMistakesPage client={client} />);
    expect(await screen.findByText('SECRET_ANSWER_40_DEG')).toBeVisible();

    // Trigger slow request on term 1 (homework)
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'homework' } });
    // Immediately cleared while loading — zero residual answers
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(container.innerHTML).not.toContain('SECRET_ANALYSIS_TEXT');
    expect(container.innerHTML).not.toContain('SECRET_RUBRIC_STEP');
    expect(container.innerHTML).not.toContain('SECRET_TEACHER_COMMENT');

    // Switch to term 2 while term 1 slow request is still in flight
    fireEvent.change(screen.getByLabelText('选择季度'), { target: { value: 't-final' } });

    // Resolve term 2 first (even with raw unstripped fields, page enforces parseStudentMistakeFeed)
    await act(async () => {
      resolveTerm2(term2HiddenRaw as unknown as StudentMistakeFeed);
    });
    expect(await screen.findByText('期末二刷题：隐藏答案态。')).toBeVisible();
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');

    // Now resolve the stale slow term 1 response (show_answers=true)
    await act(async () => {
      resolveSlowTerm1(term1Visible);
    });

    // Must NOT overwrite term 2 or leak any answer/analysis/rubric/comment
    expect(screen.getByText('期末二刷题：隐藏答案态。')).toBeVisible();
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(container.innerHTML).not.toContain('SECRET_ANALYSIS_TEXT');
    expect(container.innerHTML).not.toContain('SECRET_RUBRIC_STEP');
    expect(container.innerHTML).not.toContain('SECRET_TEACHER_COMMENT');
  });

  it('R2-P1-04：显式切换季度收到错误季度响应时清空结果并展示可恢复错误，重试后恢复', async () => {
    const wrongTermFeed = parseStudentMistakeFeed(rawFeed(false)); // items have term_id: 't-fall'
    const rightTermFeed = parseStudentMistakeFeed({
      ...rawFeed(false),
      term_id: 't-final',
      items: [{ ...rawFeed(false).items[0], mistake_id: 'sm-final', term_id: 't-final', stem: '期末正确季度题' }],
    });

    const load = vi.fn()
      .mockResolvedValueOnce(wrongTermFeed)
      .mockResolvedValueOnce(wrongTermFeed) // mismatch when requesting t-final
      .mockResolvedValueOnce(rightTermFeed); // retry succeeds

    const client: StudentMistakeClient = {
      load,
      updateMastery: vi.fn(async (id, state) => ({ mistake_id: id, mastery_state: state })),
    };

    render(<VNextStudentMistakesPage client={client} />);
    expect(await screen.findByText('求等腰三角形顶角的大小。')).toBeVisible();

    fireEvent.change(screen.getByLabelText('选择季度'), { target: { value: 't-final' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(screen.queryByText('求等腰三角形顶角的大小。')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('期末正确季度题')).toBeVisible();
  });

  it('R3-P1-02：默认首屏季度错配、仅切来源错配、混合季度响应均物理清空 feed 且不泄题', async () => {
    const initialMismatch = parseStudentMistakeFeed({
      ...rawFeed(true),
      term_id: 't-final', // mismatches current term t-fall
      items: [{ ...rawFeed(true).items[0], term_id: 't-final' }],
    });
    const sourceMismatch = parseStudentMistakeFeed({
      ...rawFeed(true),
      term_id: 't-fall',
      items: [{ ...rawFeed(true).items[0], term_id: 't-fall', sources: ['homework'] }],
    });
    const mixedTerms = parseStudentMistakeFeed({
      ...rawFeed(true),
      term_id: 't-fall',
      items: [
        { ...rawFeed(true).items[0], mistake_id: 'm-a', term_id: 't-fall', sources: ['exit_ticket'] },
        { ...rawFeed(true).items[1], mistake_id: 'm-b', term_id: 't-final', sources: ['exit_ticket'] },
      ],
    });

    const load = vi.fn()
      .mockResolvedValueOnce(initialMismatch)
      .mockResolvedValueOnce(sourceMismatch)
      .mockResolvedValueOnce(mixedTerms);

    const client: StudentMistakeClient = {
      load,
      updateMastery: vi.fn(async (id, state) => ({ mistake_id: id, mastery_state: state })),
    };

    const { container } = render(<VNextStudentMistakesPage client={client} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(screen.queryByRole('button', { name: '标记已掌握' })).toBeNull();

    // Switch source only (no explicit term change) -> server returns homework for exit_ticket filter
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'exit_ticket' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');

    // Retry returns mixed terms -> still rejected & zero leakage
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(client.updateMastery).not.toHaveBeenCalled();
  });

  it('R4-P1-01：首屏固化 t1 后，切来源/重试省略 terms（或同时省略 term_id）返回 t2 含答案均拒收且禁止标记掌握，同 t1 正常展示', async () => {
    const t1Initial = parseStudentMistakeFeed(rawFeed(false));
    const t2NoTermsWithTermId = parseStudentMistakeFeed({
      student_name: '林思远',
      term_id: 't-final',
      show_answers: true,
      items: [{ ...rawFeed(true).items[0], mistake_id: 'sm-t2-a', term_id: 't-final', sources: ['homework'] }],
    });
    const t2NoTermsNoTermId = parseStudentMistakeFeed({
      student_name: '林思远',
      show_answers: true,
      items: [{ ...rawFeed(true).items[0], mistake_id: 'sm-t2-b', term_id: 't-final', sources: ['exit_ticket'] }],
    });
    const t2RetryNoTerms = parseStudentMistakeFeed({
      student_name: '林思远',
      term_id: 't-final',
      show_answers: true,
      items: [{ ...rawFeed(true).items[0], mistake_id: 'sm-t2-c', term_id: 't-final', sources: ['exit_ticket'] }],
    });
    const t1NoTermsValid = parseStudentMistakeFeed({
      student_name: '林思远',
      show_answers: false,
      items: [{
        ...rawFeed(false).items[0],
        mistake_id: 'sm-t1-ok',
        term_id: 't-fall',
        stem: '已固化 t1 季度切来源正常题',
        sources: ['homework'],
      }],
    });

    const load = vi.fn()
      .mockResolvedValueOnce(t1Initial)
      .mockResolvedValueOnce(t2NoTermsWithTermId)
      .mockResolvedValueOnce(t2NoTermsNoTermId)
      .mockResolvedValueOnce(t2RetryNoTerms)
      .mockResolvedValueOnce(t1NoTermsValid);
    const updateMastery = vi.fn(async (id: string, state: 'pending' | 'practicing' | 'mastered') => ({
      mistake_id: id,
      mastery_state: state,
    }));

    const { container } = render(<VNextStudentMistakesPage client={{ load, updateMastery }} />);
    expect(await screen.findByText('求等腰三角形顶角的大小。')).toBeVisible();

    // 1) Switch source -> request explicitly carries confirmed term t-fall; response omits terms & returns t-final + show_answers=true -> rejected, zero leakage
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'homework' } });
    await waitFor(() => expect(load).toHaveBeenNthCalledWith(
      2,
      { termId: 't-fall', source: 'homework' },
      expect.any(AbortSignal),
    ));
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(container.innerHTML).not.toContain('SECRET_ANALYSIS_TEXT');
    expect(container.innerHTML).not.toContain('SECRET_RUBRIC_STEP');
    expect(container.innerHTML).not.toContain('SECRET_TEACHER_COMMENT');
    expect(screen.queryByRole('button', { name: '标记已掌握' })).toBeNull();

    // 2) Switch source -> response omits BOTH terms and term_id, item is t-final -> rejected
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'exit_ticket' } });
    await waitFor(() => expect(load).toHaveBeenNthCalledWith(
      3,
      { termId: 't-fall', source: 'exit_ticket' },
      expect.any(AbortSignal),
    ));
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');

    // 3) Retry -> carries confirmed term t-fall; response omits terms & returns t-final -> rejected & updateMastery never called
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(load).toHaveBeenNthCalledWith(
      4,
      { termId: 't-fall', source: 'exit_ticket' },
      expect.any(AbortSignal),
    ));
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(updateMastery).not.toHaveBeenCalled();

    // 4) Switch source -> response omits terms, item is still t-fall -> renders normally
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'homework' } });
    expect(await screen.findByText('已固化 t1 季度切来源正常题')).toBeVisible();
  });

  it('R5-P1-01：响应非空 terms 不含已确认季度 t1 时拒收并保持 select=t1；省略 terms 或 terms 含 t1 时正常展示', async () => {
    const t1Initial = parseStudentMistakeFeed(rawFeed(false));
    const missingT1InTerms = parseStudentMistakeFeed({
      student_name: '林思远',
      term_id: 't-fall',
      show_answers: true,
      terms: [{ id: 't-final', name: '2026 期末', is_current: true }],
      items: [{ ...rawFeed(true).items[0], mistake_id: 'sm-x1', term_id: 't-fall', sources: ['homework'] }],
    });
    const omittedTermsT1 = parseStudentMistakeFeed({
      student_name: '林思远',
      term_id: 't-fall',
      show_answers: false,
      items: [{ ...rawFeed(false).items[0], mistake_id: 'sm-x2', term_id: 't-fall', stem: '省略 terms 的 t1 题', sources: ['exit_ticket'] }],
    });
    const reorderedTermsWithT1 = parseStudentMistakeFeed({
      student_name: '林思远',
      term_id: 't-fall',
      show_answers: false,
      terms: [
        { id: 't-final', name: '2026 期末', is_current: true },
        { id: 't-fall', name: '2026 秋季', is_current: false },
      ],
      items: [{ ...rawFeed(false).items[0], mistake_id: 'sm-x3', term_id: 't-fall', stem: '重排 terms 含 t1 题', sources: ['homework'] }],
    });

    const load = vi.fn()
      .mockResolvedValueOnce(t1Initial)
      .mockResolvedValueOnce(missingT1InTerms)
      .mockResolvedValueOnce(omittedTermsT1)
      .mockResolvedValueOnce(reorderedTermsWithT1);
    const updateMastery = vi.fn(async (id: string, state: 'pending' | 'practicing' | 'mastered') => ({
      mistake_id: id,
      mastery_state: state,
    }));

    const { container } = render(<VNextStudentMistakesPage client={{ load, updateMastery }} />);
    expect(await screen.findByText('求等腰三角形顶角的大小。')).toBeVisible();
    const termSelect = screen.getByLabelText('选择季度') as HTMLSelectElement;
    expect(termSelect.value).toBe('t-fall');

    // 1) Non-empty terms=[t-final] missing confirmed t-fall, with show_answers=true -> rejected, zero leakage, select stays t-fall, zero updateMastery
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'homework' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('季度或来源与当前筛选不一致');
    expect(termSelect.value).toBe('t-fall');
    expect(container.innerHTML).not.toContain('SECRET_ANSWER_40_DEG');
    expect(container.innerHTML).not.toContain('SECRET_ANALYSIS_TEXT');
    expect(container.innerHTML).not.toContain('SECRET_RUBRIC_STEP');
    expect(container.innerHTML).not.toContain('SECRET_TEACHER_COMMENT');
    expect(screen.queryByRole('button', { name: '标记已掌握' })).toBeNull();
    expect(updateMastery).not.toHaveBeenCalled();

    // 2) Omitted terms with t-fall item -> renders normally
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'exit_ticket' } });
    expect(await screen.findByText('省略 terms 的 t1 题')).toBeVisible();
    expect(termSelect.value).toBe('t-fall');

    // 3) Non-empty terms=[t-final, t-fall] containing t-fall -> renders normally and keeps select.value=t-fall
    fireEvent.change(screen.getByLabelText('选择来源'), { target: { value: 'homework' } });
    expect(await screen.findByText('重排 terms 含 t1 题')).toBeVisible();
    expect(termSelect.value).toBe('t-fall');
  });
});
