import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { api, type RecognizeQuestionResponse } from '@/lib/api';
import { PoolPhotoCaptureDialog } from './QuestionPoolWorkbench';
import {
  canAutoVerifyPhotoQuestion,
  needsAiAnswerConfirmation,
  resolvePhotoAnswerSource,
} from './poolPhotoHelpers';

afterEach(() => vi.restoreAllMocks());

type RecQ = RecognizeQuestionResponse['question'];

const baseRecQ = (overrides: Partial<RecQ> = {}): RecQ => ({
  title: '示例题',
  no: '1',
  kind: 'choice',
  maxScore: 3,
  stemLatex: '已知 $a=1$，下列结论正确的是',
  optionsJson: ['A. $a>0$', 'B. $a<0$'],
  optionLayout: 'inline-4',
  parts: [],
  answerLatex: 'A',
  analysisLatex: '显然成立',
  answerSource: 'official',
  knowledgePoints: [],
  figure_bbox: null,
  figureCaption: null,
  figureKind: 'none',
  figureSvg: null,
  figureMode: 'auto',
  ...overrides,
});

describe('poolPhotoHelpers 严守入库与 AI 确认门禁', () => {
  // @regression HB-REG-CARBON-WAVE3-20270101
  it('复合题含 AI 子问答案时，仅改顶层文本仍需显式确认且保留 ai_generated', () => {
    const recQ = baseRecQ({
      kind: 'written',
      answerSource: 'ai_generated',
      answerLatex: '',
      analysisLatex: '',
      parts: [{
        id: 'p1', partNo: '(1)', kind: 'written', maxScore: 5, stemLatex: '求值',
        structuredOptions: [], optionLayout: 'auto', answerLatex: 'AI子问答案', analysisLatex: 'AI解析',
        rubric: [], figureSvg: null, figureImageKey: null,
      }],
    });
    expect(needsAiAnswerConfirmation(recQ, '顶层修订答案', '')).toBe(true);
    expect(resolvePhotoAnswerSource(recQ, '顶层修订答案', '', false)).toBe('ai_generated');
    expect(resolvePhotoAnswerSource(recQ, '顶层修订答案', '', true)).toBe('teacher');
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('占位题干、冲突/未验算解析、缺图 in_stem_figure 或缺矢量图均禁止自动标 verified', () => {
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({ stemLatex: '题干待补全' }))).toBe(false);
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({ stemLatex: '正常' }), { stemLatex: '待补全' })).toBe(false);
    expect(canAutoVerifyPhotoQuestion('teacher', '[冲突待核]', baseRecQ())).toBe(false);
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({
      parts: [{
        id: 'p1', partNo: '(1)', kind: 'written', maxScore: 5, stemLatex: '求证',
        structuredOptions: [], optionLayout: 'auto', answerLatex: 'x', analysisLatex: '[未经数值沙箱验证]',
        rubric: [], figureSvg: null, figureImageKey: null,
      }],
    }))).toBe(false);
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({
      optionLayout: 'in_stem_figure', figureSvg: null,
    }), { optionLayout: 'in_stem_figure', hasValidStemFigure: false, hasValidSvg: false })).toBe(false);
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({
      optionLayout: 'in_stem_figure', figureSvg: null,
    }), { optionLayout: 'in_stem_figure', hasValidStemFigure: true, hasValidSvg: false })).toBe(true);
    expect(canAutoVerifyPhotoQuestion('teacher', 'ok', baseRecQ({
      figureKind: 'geometry',
      figureSvg: '<svg viewBox="0 0 10 10"></svg>',
      structuredOptions: [{ key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'opt-a.png' }],
    }))).toBe(false);
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('题库拍照录题透传 croppedOptionFigures 为 optionFigureImages，非选择题不透传', async () => {
    vi.spyOn(api, 'recognizeQuestion').mockResolvedValue({
      question: baseRecQ({
        stemLatex: '下列图形对称的是',
        optionsJson: ['A. 甲', 'B. 乙'],
        optionLayout: 'grid-2',
        answerSource: 'official',
      }),
      croppedFigure: null,
      croppedOptionFigures: [
        { optionKey: 'A', mime: 'image/jpeg', data: 'AAAA' },
        { optionKey: 'B', mime: 'image/jpeg', data: 'BBBB' },
      ],
      similarPaperQuestions: [],
      similarMistakes: [],
    });
    const createSpy = vi.spyOn(api, 'createPoolQuestion').mockResolvedValue({
      question: {
        id: 'pq-new', ownerId: 't1', poolStatus: 'verified', subject: '', kind: 'choice',
        defaultMaxScore: 3, stemLatex: '下列图形对称的是', optionsJson: ['A. 甲', 'B. 乙'],
        structuredOptions: [], optionLayout: 'grid-2', parts: [], answerLatex: 'A',
        analysisLatex: '显然成立', answerSource: 'official', figureKind: 'none', diagramSpec: null,
        figureSvg: null, figureTikz: null, figureCaption: null, figureImageKey: null, figureMode: 'auto',
        knowledgePoints: [], rubric: [], normalizedText: '下列图形对称的是',
        embedding: null, embeddingSpace: '', hasEmbedding: false,
        contentFingerprint: '', answerFingerprint: '', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
      } as never,
      questionVersion: 'a'.repeat(64),
      reused: false,
    });
    vi.spyOn(api, 'listTopics').mockResolvedValue([]);

    render(
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <PoolPhotoCaptureDialog open onOpenChange={vi.fn()} papers={[]} onCreated={vi.fn()} />
        </MemoryRouter>
      </AppProviders>,
    );
    const input = screen.getByLabelText('选择单题图片入库');
    fireEvent.change(input, { target: { files: [new File(['img'], 'q.jpg', { type: 'image/jpeg' })] } });
    await screen.findByDisplayValue('下列图形对称的是');
    fireEvent.click(screen.getByRole('button', { name: '存入题库' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0][0]).toMatchObject({
      optionFigureImages: [
        { optionKey: 'A', mime: 'image/jpeg', data: 'AAAA' },
        { optionKey: 'B', mime: 'image/jpeg', data: 'BBBB' },
      ],
    });
    createSpy.mockClear();
    fireEvent.change(screen.getByLabelText('选择单题图片入库'), { target: { files: [new File(['img2'], 'q2.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /q2\.jpg/ }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole('button', { name: /q2\.jpg/ })[0]);
    await screen.findByDisplayValue('下列图形对称的是');
    const selectKind = screen.getByRole('combobox', { name: '题型' });
    await waitFor(() => expect(selectKind).toBeEnabled());
    fireEvent.keyDown(selectKind, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /解答|简答|计算/ }));
    fireEvent.click(screen.getByRole('button', { name: '存入题库' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0][0]).toMatchObject({ kind: 'written' });
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('optionFigureImages');
  });
});
