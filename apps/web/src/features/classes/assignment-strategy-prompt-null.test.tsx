import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { AssignmentFormModal } from './AssignmentFormModal';
import { BatchStrategyDialog } from '../batches/detail/BatchStrategyDialog';
import { useBatchStrategy } from '../batches/detail/useBatchStrategy';

afterEach(() => vi.restoreAllMocks());

function StrategyHarness({ initialTemplateId }: { initialTemplateId: string | null }) {
  const batch = {
    id: 'b-null', classId: null, ownerId: 't1', title: '周练', referenceText: '', referenceFiles: [],
    promptTemplateId: initialTemplateId, assessmentDate: '2026-12-05', assessmentSource: 'homework',
    highRes: false, solveBeforeGrade: false, recheckMode: 'smart', instructions: '',
    createdAt: '2026-12-05T00:00:00Z',
  };
  const detail = {
    batchId: batch.id, batch, isUploadBatch: true, meQuery: { data: { id: 't1', prefs: {} } },
  } as unknown as Parameters<typeof useBatchStrategy>[0]['detail'];
  const strategy = useBatchStrategy({ detail });
  return (
    <>
      <button type="button" onClick={() => strategy.openStrategy()}>打开策略</button>
      <BatchStrategyDialog detail={detail as never} strategy={strategy} />
    </>
  );
}

describe('promptTemplateId null 偏好保留', () => {
  // @regression HB-REG-CARBON-WAVE3-20270101
  it('管理员代布置作业切回「沿用任课教师的批改要求」时不传 promptTemplateId: null', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({
      id: 'admin-1', username: 'admin', role: 'admin', disabled: false,
      prefs: { locale: 'zh-CN', embeddingMode: 'local', defaultHighRes: false, defaultSolveBeforeGrade: false, defaultRecheckMode: 'smart' },
      createdAt: '2026-01-01T00:00:00Z',
    });
    vi.spyOn(api, 'listProviders').mockResolvedValue([]);
    vi.spyOn(api, 'listPromptTemplates').mockResolvedValue([
      { id: 'builtin-grade-strict', ownerId: 'system', scope: 'grade', name: '中高考严格过程版', description: '', body: 'b', builtin: true, createdAt: '', updatedAt: '' },
      { id: 'tpl-t2', ownerId: 'teacher-2', scope: 'grade', name: '李老师模板', description: '', body: 'b', builtin: false, createdAt: '', updatedAt: '' },
    ]);
    const createSpy = vi.spyOn(assignmentsApi, 'createAssignment').mockResolvedValue({
      id: 'a1', ownerId: 'teacher-2', classId: 'c2', batchId: 'b2', title: '代数作业',
      description: '', attachments: [], dueAt: null, allowResubmit: true,
      showAnswers: false, status: 'open', createdAt: '', updatedAt: '', className: '二班',
      batch: {} as never, counts: {} as never, roster: [], hasQuestionSnapshot: false, questionSnapshotCount: 0,
    });

    render(
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AssignmentFormModal
            open onOpenChange={vi.fn()} mode="create"
            classId="c2" classOwnerId="teacher-2" className="二班" papers={[]}
          />
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.change(await screen.findByLabelText(/作业标题/), { target: { value: '代数作业' } });
    fireEvent.click(screen.getByRole('button', { name: /本次批改/ }));
    const select = await screen.findByRole('combobox', { name: '批改要求' });
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /李老师模板/ }));
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '沿用任课教师的批改要求' }));
    fireEvent.click(screen.getByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('promptTemplateId');
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('批次 promptTemplateId=null 时仅改日期不覆盖为 builtin-grade-strict；从自定义切回沿用时传 null', async () => {
    vi.spyOn(api, 'listPromptTemplates').mockResolvedValue([
      { id: 'builtin-grade-strict', ownerId: 'system', scope: 'grade', name: '中高考严格过程版', description: '', body: 'b', builtin: true, createdAt: '', updatedAt: '' },
      { id: 'tpl-1', ownerId: 't1', scope: 'grade', name: '自定义口径', description: '', body: 'b', builtin: false, createdAt: '', updatedAt: '' },
    ]);
    vi.spyOn(api, 'listClasses').mockResolvedValue([]);
    const updateSpy = vi.spyOn(api, 'updateBatch').mockResolvedValue({} as never);

    const view = render(
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><StrategyHarness initialTemplateId={null} /></MemoryRouter>
      </AppProviders>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开策略' }));
    const d1 = await screen.findByRole('dialog');
    fireEvent.change(within(d1).getByLabelText('测评日期'), { target: { value: '2026-12-06' } });
    fireEvent.click(within(d1).getByRole('button', { name: '保存批改策略' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy.mock.calls[0][1]).not.toHaveProperty('promptTemplateId');
    expect(updateSpy.mock.calls[0][1]).toMatchObject({ assessmentDate: '2026-12-06' });
    view.unmount();

    updateSpy.mockClear();
    render(
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><StrategyHarness initialTemplateId="tpl-1" /></MemoryRouter>
      </AppProviders>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开策略' }));
    const d2 = await screen.findByRole('dialog');
    const sel = within(d2).getByRole('combobox', { name: '批改口径模板' });
    fireEvent.keyDown(sel, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '沿用教学偏好' }));
    fireEvent.click(within(d2).getByRole('button', { name: '保存批改策略' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy.mock.calls[0][1]).toMatchObject({ promptTemplateId: null });
  });
});
