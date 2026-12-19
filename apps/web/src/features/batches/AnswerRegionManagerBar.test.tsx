import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerRegion, QuestionResult } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { bumpSessionEpoch } from '@/lib/sessionChanges';
import {
  AnswerRegionManagerBar,
  PositionWarningBanner,
  RecropModeToggle,
} from './AnswerRegionManagerBar';
import { classifyObjectiveQuestion, shouldDeferAnswerSlice } from './CompactReviewEvidence';
import { SubmissionGradePage } from './SubmissionGradePage';

const recropReplaceAll = vi.hoisted(() => vi.fn());
const deleteAnswerRegion = vi.hoisted(() => vi.fn());
const getSubmission = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getSubmission,
    },
  };
});

vi.mock('@/lib/gradingRegionApi', () => ({
  gradingRegionApi: {
    recropReplaceAll,
    deleteAnswerRegion,
  },
}));

describe('AnswerRegionManagerBar & PositionWarningBanner & shouldDeferAnswerSlice', () => {
  beforeEach(() => {
    recropReplaceAll.mockReset();
    deleteAnswerRegion.mockReset();
    getSubmission.mockReset();
  });

  it('never defers answer slice when positionWarning or anchor_fallback is present on a clear objective question', () => {
    const baseFill = {
      status: 'ok' as const,
      verdict: 'correct' as const,
      maxScore: 3,
      studentAnswerLatex: '100^\\circ',
      comment: '计算正确',
      paperQuestion: {
        kind: 'fill' as const,
        stemLatex: '已知角度，填空 ____',
        optionsJson: [],
        structuredOptions: [],
        answerLatex: '100^\\circ',
        figureKind: 'none' as const,
      },
    };
    const cls = classifyObjectiveQuestion(baseFill);
    expect(cls.isFill).toBe(true);
    // 正常清晰填空题：默认折叠切片
    expect(
      shouldDeferAnswerSlice(
        {
          ...baseFill,
          answerRegions: [{ page: 3, bbox: [40, 200, 920, 280], kind: 'work' }],
        },
        cls,
      ),
    ).toBe(true);

    // 存在护栏告警（warning）：严禁折叠隐藏切片
    expect(
      shouldDeferAnswerSlice(
        {
          ...baseFill,
          answerRegions: [
            {
              page: 3,
              bbox: [40, 200, 920, 280],
              kind: 'work',
              warning: '与第 13 题在第 3 页作答框高度重叠',
            },
          ],
        },
        cls,
      ),
    ).toBe(false);

    // 仅由 anchor_y 估算回退生成的低置信度框：也不静默隐藏切片
    expect(
      shouldDeferAnswerSlice(
        {
          ...baseFill,
          answerRegions: [
            {
              page: 3,
              bbox: [40, 200, 920, 272],
              kind: 'work',
              source: 'anchor_fallback',
            },
          ],
        },
        cls,
      ),
    ).toBe(false);
  });

  it('supports selecting regions, two-step confirmed single-region delete, and replace-all trigger', () => {
    const regions: AnswerRegion[] = [
      { page: 3, bbox: [40, 180, 900, 260], kind: 'work' },
      { page: 3, bbox: [40, 320, 900, 420], kind: 'annotated_figure' },
    ];
    const onSelect = vi.fn();
    const onDelete = vi.fn();
    const onReplaceAll = vi.fn();

    render(
      <AnswerRegionManagerBar
        regions={regions}
        activeRegionIndex={0}
        onSelectRegion={onSelect}
        onDeleteRegion={onDelete}
        onRecropReplaceAll={onReplaceAll}
      />,
    );

    expect(screen.getByText('作答区域（2）')).toBeInTheDocument();
    fireEvent.click(screen.getByText('区域 2 · P3·图'));
    expect(onSelect).toHaveBeenCalledWith(1, 3);

    // 二次确认防误删：首次点击出现“确认删”，取消不触发删除
    fireEvent.click(screen.getByRole('button', { name: '删除区域 2' }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消删除区域 2' }));
    expect(screen.queryByRole('button', { name: '确认删除区域 2' })).toBeNull();

    // 再次点击并确认删除
    fireEvent.click(screen.getByRole('button', { name: '删除区域 2' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除区域 2' }));
    expect(onDelete).toHaveBeenCalledWith(1);

    // 点击整组重框
    fireEvent.click(screen.getByText('整组重框'));
    expect(onReplaceAll).toHaveBeenCalledTimes(1);
  });

  it('renders PositionWarningBanner and RecropModeToggle interactions cleanly', () => {
    const onLocate = vi.fn();
    const onRecrop = vi.fn();
    const onModeChange = vi.fn();

    render(
      <>
        <PositionWarningBanner
          warning="与第 13 题在第 3 页作答框高度重叠"
          onLocateOriginal={onLocate}
          onRecrop={onRecrop}
        />
        <RecropModeToggle
          mode="single"
          onModeChange={onModeChange}
          regionIndex={0}
          existingRegionCount={2}
        />
      </>,
    );

    expect(screen.getByText('定位待确认')).toBeInTheDocument();
    expect(screen.getByText('与第 13 题在第 3 页作答框高度重叠')).toBeInTheDocument();
    fireEvent.click(screen.getByText('核对原卷'));
    expect(onLocate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('手动重框'));
    expect(onRecrop).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('radio', { name: /整组替换为本次单框/ }));
    expect(onModeChange).toHaveBeenCalledWith('replace_all');
  });

  it('integrates multi-region delete, replace-all recrop, and stale-session guard in SubmissionGradePage', async () => {
    const reg1: AnswerRegion = {
      page: 3,
      bbox: [40, 180, 920, 260],
      kind: 'work',
      warning: '与第 13 题在第 3 页作答框高度重叠，切片可能包含邻题内容',
    };
    const reg2: AnswerRegion = {
      page: 3,
      bbox: [40, 320, 920, 420],
      kind: 'work',
      warning: '与第 13 题在第 3 页作答框高度重叠，切片可能包含邻题内容',
    };
    const baseResult: QuestionResult & { paperQuestion: null } = {
      id: 'res-12',
      submissionId: 'sub-1',
      paperQuestionId: null,
      questionId: null,
      paperItemId: null,
      orderIndex: 0,
      questionNo: '12',
      page: 3,
      pages: [3],
      anchorY: 220,
      selectedOption: null,
      answerRegions: [reg1, reg2],
      answerSliceKey: 'submissions/sub-1/slices/12-old.webp',
      partResults: [],
      verdict: 'correct',
      score: 3,
      maxScore: 3,
      status: 'ok',
      studentAnswerLatex: '100^\\circ',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '答案正确',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: {
        model: 'test-model',
        durationMs: 120,
        inputTokens: 100,
        outputTokens: 40,
        positionWarning: '与第 13 题在第 3 页作答框高度重叠，切片可能包含邻题内容',
      },
      recheck: null,
      updatedAt: '2026-12-19T08:00:00.000Z',
      paperQuestion: null,
    };

    const submission = {
      id: 'sub-1',
      batchId: 'batch-1',
      label: '张同学',
      status: 'done' as const,
      pageCount: 4,
      sourceFiles: [],
      totalScore: 3,
      maxScore: 3,
      needsReviewCount: 0,
      results: [baseResult],
    };

    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(['batch', 'batch-1'], {
      id: 'batch-1',
      title: '八年级数学',
      ownerId: 'teacher-1',
      referenceText: '',
      referenceFiles: [],
      instructions: '',
      submissions: [submission],
    });
    client.setQueryData(['prompt-templates', 'grade'], []);
    client.setQueryData(['me'], { id: 'teacher-1', role: 'teacher', prefs: {} });
    client.setQueryData(['submission', 'sub-1'], submission);

    render(
      <MemoryRouter initialEntries={['/batches/batch-1/submissions/sub-1?resultId=res-12']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    // 1. 定位待确认告警条与多区域管理条立即可见（未被折叠）
    expect(screen.getByText('定位待确认')).toBeInTheDocument();
    expect(screen.getByText('作答区域（2）')).toBeInTheDocument();

    // 2. 删除区域 2 -> 调用 gradingRegionApi.deleteAnswerRegion 并无损更新缓存（得分保持 3）
    const afterDelete: QuestionResult = {
      ...baseResult,
      answerRegions: [{ page: 3, bbox: [40, 180, 920, 260], kind: 'work' }],
      answerSliceKey: 'submissions/sub-1/slices/12-after-del.webp',
      aiMeta: { model: 'test-model', durationMs: 120, inputTokens: 100, outputTokens: 40 },
      updatedAt: '2026-12-19T08:01:00.000Z',
    };
    deleteAnswerRegion.mockResolvedValueOnce(afterDelete);
    getSubmission.mockResolvedValue({ ...submission, results: [{ ...afterDelete, paperQuestion: null }] });

    fireEvent.click(screen.getByRole('button', { name: '删除区域 2' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除区域 2' }));

    await waitFor(() => expect(deleteAnswerRegion).toHaveBeenCalledWith('res-12', 1));
    await waitFor(() => expect(screen.getByText('作答区域（1）')).toBeInTheDocument());
    expect(screen.queryByText('定位待确认')).toBeNull();

    // 3. 恢复 2 个区域后测试「整组重框」保存模式（调用 recropReplaceAll）
    act(() => {
      client.setQueryData(['submission', 'sub-1'], submission);
    });
    await waitFor(() => expect(screen.getByText('整组重框')).toBeInTheDocument());

    const afterReplaceAll: QuestionResult = {
      ...baseResult,
      answerRegions: [{ page: 3, bbox: [40, 180, 920, 260], kind: 'work' }],
      answerSliceKey: 'submissions/sub-1/slices/12-replace-all.webp',
      aiMeta: { model: 'test-model', durationMs: 120, inputTokens: 100, outputTokens: 40 },
      updatedAt: '2026-12-19T08:02:00.000Z',
    };
    recropReplaceAll.mockResolvedValueOnce(afterReplaceAll);
    getSubmission.mockResolvedValue({ ...submission, results: [{ ...afterReplaceAll, paperQuestion: null }] });

    fireEvent.click(screen.getByText('整组重框'));
    expect(screen.getByRole('radio', { name: /整组替换为本次单框/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByText('整组替换并保存切片'));

    await waitFor(() =>
      expect(recropReplaceAll).toHaveBeenCalledWith('res-12', {
        page: 3,
        bbox: [40, 180, 920, 260],
      }),
    );
    await waitFor(() => expect(screen.getByText('作答区域（1）')).toBeInTheDocument());

    // 4. 会话切换（epoch 变化）期间，在途删除响应被静默丢弃，不污染新会话缓存
    let resolveStale!: (value: QuestionResult) => void;
    deleteAnswerRegion.mockImplementationOnce(
      () =>
        new Promise<QuestionResult>((resolve) => {
          resolveStale = resolve;
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: '删除区域 1' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除区域 1' }));
    bumpSessionEpoch();
    await act(async () => {
      resolveStale({ ...afterReplaceAll, answerRegions: [], answerSliceKey: null });
    });
    expect(screen.getByText('作答区域（1）')).toBeInTheDocument();
  });
});
