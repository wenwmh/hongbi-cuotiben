import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuestionPart } from '@hongbi/schema';
import { PageHeader } from '@/components/ui/page-header';
import { OverflowMenu } from '@/components/ui/overflow-menu';
import { MultiSelectFilter } from '@/components/ui/multi-select-filter';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { api } from '@/lib/api';
import { EditQuestion } from './EditQuestionDialog';
import {
  isAssemblablePoolQuestion,
  isMissingFigure,
  isPendingVectorReview,
  officialTopicsOf,
  suggestedTopicsOf,
  type BankQuestion,
} from './catalog';
import { useBasket, useBasketCount } from './useBasket';

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('Wave 2-U1 Shift-Left UI & IA Contracts', () => {
  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('PageHeader 严格渲染左右双槽位，OverflowMenu 对 0 项不渲染、1 项退化普通按钮、>=2 项渲染下拉菜单', async () => {
    const onOnly = vi.fn();
    const { rerender } = render(
      <PageHeader
        title="测试页头"
        actions={
          <>
            <OverflowMenu items={[]} label="空菜单" />
            <OverflowMenu items={[{ id: 'only', label: '唯一操作', onSelect: onOnly }]} label="假下拉" />
          </>
        }
      />,
    );
    const header = screen.getByRole('banner');
    expect(header.children).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '假下拉' })).toBeNull();
    const degradedBtn = screen.getByRole('button', { name: '唯一操作' });
    fireEvent.click(degradedBtn);
    expect(onOnly).toHaveBeenCalledOnce();

    rerender(
      <OverflowMenu
        label="多操作"
        items={[
          { id: 'a', label: '导出 Word', onSelect: vi.fn() },
          { id: 'b', label: '导出 ZIP', onSelect: vi.fn() },
        ]}
      />,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: '多操作' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '导出 Word' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '导出 ZIP' })).toBeVisible();
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('MultiSelectFilter 支持多选摘要展示与一键清空', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <MultiSelectFilter
        label="来源"
        options={[
          { value: 'homework', label: '平时作业' },
          { value: 'exit_ticket', label: '出门考' },
          { value: 'exam', label: '阶段考试' },
        ]}
        value={[]}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '来源' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '平时作业' }));
    expect(onChange).toHaveBeenLastCalledWith(['homework']);

    rerender(
      <MultiSelectFilter
        label="来源"
        options={[
          { value: 'homework', label: '平时作业' },
          { value: 'exit_ticket', label: '出门考' },
          { value: 'exam', label: '阶段考试' },
        ]}
        value={['homework', 'exit_ticket']}
        onChange={onChange}
      />,
    );
    expect(screen.getByRole('button', { name: '来源' })).toHaveTextContent('来源：平时作业、出门考');
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('CompositeQuestionView 在复合题与选择题缺图时仍展示缺图提示条', () => {
    const part: QuestionPart = {
      id: 'p1', partNo: '(1)', kind: 'written', maxScore: 4, stemLatex: '证明三角形全等',
      figureSvg: null, figureImageKey: null, optionLayout: 'auto', structuredOptions: [],
      answerLatex: '', analysisLatex: '', rubric: [],
    };
    const { rerender } = render(
      <CompositeQuestionView stemLatex="如图，在 Rt△ABC 中" figureKind="geometry" parts={[part]} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('原题配图缺失 · 请进行 AI 矢量重绘或回原卷框选配图');

    rerender(
      <CompositeQuestionView
        stemLatex="如图，观察图形选择正确结论"
        figureKind="geometry"
        structuredOptions={[
          { key: 'A', contentLatex: '结论甲', figureSvg: null, figureImageKey: null },
          { key: 'B', contentLatex: '结论乙', figureSvg: null, figureImageKey: null },
        ]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('原题配图缺失 · 请进行 AI 矢量重绘或回原卷框选配图');
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('严格区分缺配图与待审矢量图，隔离未入库 AI 考点并统一试题篮 readiness 口径', () => {
    const missingFigQ = {
      id: 'q-miss', kind: 'written', poolStatus: 'candidate', stemLatex: '如图，求角度',
      figureKind: 'geometry', figureSvg: null, figureImageKey: null, hasFigureSvg: false,
      knowledgePoints: ['AI 野考点'], defaultMaxScore: 6, usageCount: 0, updatedAt: '2027-01-01T00:00:00Z',
    } as unknown as BankQuestion;
    const pendingSvgQ = {
      ...missingFigQ, id: 'q-pend', hasFigureSvg: true, pendingVector: true,
    } as unknown as BankQuestion;
    const readyQ = {
      ...missingFigQ, id: 'q-ready', poolStatus: 'verified', hasFigureSvg: true, pendingVector: false,
      readiness: { canVerify: true, canConfirmAnswer: true, canAssemble: true },
    } as unknown as BankQuestion;

    expect(isMissingFigure(missingFigQ)).toBe(true);
    expect(isPendingVectorReview(missingFigQ)).toBe(false);
    expect(isMissingFigure(pendingSvgQ)).toBe(false);
    expect(isPendingVectorReview(pendingSvgQ)).toBe(true);
    expect(officialTopicsOf(missingFigQ)).toEqual([]);
    expect(suggestedTopicsOf(missingFigQ)).toEqual(['AI 野考点']);
    expect(isAssemblablePoolQuestion(missingFigQ)).toBe(false);
    expect(isAssemblablePoolQuestion(readyQ)).toBe(true);

    const basketHook = renderHook(() => useBasket('t1', [missingFigQ, readyQ]));
    const countHook = renderHook(() => useBasketCount('t1'));
    fireEvent.click(document.body);
    basketHook.result.current[1](new Map([[missingFigQ.id, missingFigQ], [readyQ.id, readyQ]]));
    return waitFor(() => {
      expect(countHook.result.current).toBe(1);
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('EditQuestion 支持复合题小问编辑、采纳 AI 建议考点，并一键保存审定入正式库', async () => {
    const patch = vi.spyOn(api, 'updatePoolQuestion').mockResolvedValue({
      question: { id: 'q-comp', poolStatus: 'verified' },
    } as never);
    const q = {
      id: 'q-comp', kind: 'written', poolStatus: 'candidate', answerSource: 'ai_generated',
      stemLatex: '已知抛物线', defaultMaxScore: 10, usageCount: 0, subject: '数学',
      knowledgePoints: ['二次函数候选'], optionsJson: [], answerLatex: '', analysisLatex: '',
      updatedAt: '2027-01-01T00:00:00Z',
      parts: [{
        id: 'part-1', partNo: '(1)', kind: 'written', maxScore: 4, stemLatex: '求解析式',
        answerLatex: 'y=x^2', analysisLatex: '待核', optionLayout: 'auto', structuredOptions: [],
        figureSvg: null, figureImageKey: null, rubric: [],
      }],
    } as unknown as BankQuestion;

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <EditQuestion q={q} close={vi.fn()} update={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(screen.getByText('AI 建议考点（点击采纳）')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '＋ 二次函数候选' }));
    fireEvent.change(screen.getByLabelText('第 1 小问答案'), { target: { value: 'y=x^2-1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并审定入正式库' }));

    await waitFor(() => expect(patch).toHaveBeenCalledOnce());
    expect(patch).toHaveBeenCalledWith('q-comp', expect.objectContaining({
      poolStatus: 'verified',
      answerSource: 'teacher',
      knowledgePoints: ['二次函数候选'],
      parts: [expect.objectContaining({ id: 'part-1', answerLatex: 'y=x^2-1' })],
    }));
  });
});
